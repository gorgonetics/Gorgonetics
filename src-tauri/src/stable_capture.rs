//! Read the game's stable panel from a screenshot (appearance study, design
//! §1c): the animal open in the stable, its portrait, and the text beside
//! it (name, parents, attributes). Text is read with Windows' built-in OCR;
//! other platforms report the feature unavailable.
//!
//! The panel is found by its "Name:" label rather than a fixed position, so
//! a moved panel or another UI scale still works. Everything is sized from
//! that label's height.

use serde::Serialize;
use std::path::{Path, PathBuf};
use xcap::image::{imageops, RgbaImage};

#[derive(Serialize, Clone, Debug)]
pub struct TextLine {
    pub text: String,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

#[derive(Serialize)]
pub struct StablePanel {
    /// Lines read from the panel, in the upscaled panel crop's pixels.
    pub lines: Vec<TextLine>,
    /// File name under the captures folder of the cropped portrait, if the
    /// black preview box was found.
    pub portrait: Option<String>,
}

/// Find the game window, capture it, and read the stable panel.
pub fn read_stable_panel(captures: &Path) -> Result<StablePanel, String> {
    read_panel(&capture_game()?, captures)
}

/// Read the stable panel from a captured frame.
pub fn read_panel(frame: &RgbaImage, captures: &Path) -> Result<StablePanel, String> {
    let full = ocr(frame)?;
    let label = full
        .iter()
        .find(|l| l.text.trim_end_matches(':').trim().eq_ignore_ascii_case("name") && l.text.contains(':'))
        .or_else(|| full.iter().find(|l| l.text.trim().eq_ignore_ascii_case("name:")))
        .cloned()
        .ok_or("No stable panel found. Open an animal in the stable (View Stable) and try again.")?;
    let unit = label.h.max(8.0);

    // The panel: from just left of the labels to the value column's end, and
    // down to the last attribute (about 32 label heights at any UI scale).
    let x0 = (label.x - unit).max(0.0) as u32;
    let y0 = (label.y - unit).max(0.0) as u32;
    let x1 = ((label.x + unit * 38.0) as u32).min(frame.width());
    let y1 = ((label.y + unit * 34.0) as u32).min(frame.height());
    let panel = imageops::crop_imm(frame, x0, y0, x1 - x0, y1 - y0).to_image();
    // OCR misreads this font at its native size ("100" as "m"); twice the
    // size reads cleanly.
    let big = imageops::resize(&panel, panel.width() * 2, panel.height() * 2, imageops::FilterType::CatmullRom);
    let lines = ocr(&big)?;

    let portrait = match find_portrait(frame, &label) {
        Some((px, py, pw, ph)) => {
            std::fs::create_dir_all(captures).map_err(|e| e.to_string())?;
            let name = format!("portrait-{}.png", now_millis());
            imageops::crop_imm(frame, px, py, pw, ph)
                .to_image()
                .save(captures.join(&name))
                .map_err(|e| e.to_string())?;
            Some(name)
        }
        None => None,
    };
    Ok(StablePanel { lines, portrait })
}

/// Move a capture into a pet's image folder; returns its new file name.
pub fn attach(captures: &Path, images: &Path, name: &str) -> Result<String, String> {
    if name.contains(['/', '\\']) || name.contains("..") {
        return Err("invalid capture name".into());
    }
    std::fs::create_dir_all(images).map_err(|e| e.to_string())?;
    let target = format!("stable-{name}");
    std::fs::rename(captures.join(name), images.join(&target)).map_err(|e| e.to_string())?;
    Ok(target)
}

pub fn captures_dir(cache: PathBuf) -> PathBuf {
    cache.join("captures")
}

fn now_millis() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// The visible Project Gorgon window, captured. An exact title wins over
/// titles that merely contain it (a browser tab on the wiki, say).
pub fn capture_game() -> Result<RgbaImage, String> {
    let windows = xcap::Window::all().map_err(|e| format!("could not list windows: {e}"))?;
    let mut candidates: Vec<(bool, xcap::Window)> = Vec::new();
    for w in windows {
        let title = w.title().unwrap_or_default();
        if !title.to_lowercase().contains("project gorgon") || w.is_minimized().unwrap_or(true) {
            continue;
        }
        candidates.push((title.trim() == "Project Gorgon", w));
    }
    candidates.sort_by_key(|(exact, _)| !*exact);
    let (_, window) = candidates
        .into_iter()
        .next()
        .ok_or("No visible Project Gorgon window found. Is the game running and not minimised?")?;
    window
        .capture_image()
        .map_err(|e| format!("could not capture the game window: {e}"))
}

fn is_black(img: &RgbaImage, x: u32, y: u32) -> bool {
    let p = img.get_pixel(x, y);
    p[0] < 12 && p[1] < 12 && p[2] < 12
}

/// The black preview box above the "Name:" label: the longest run of columns,
/// then the rows, with a fair share of pure black. The animal covers much of
/// the box, so the share is low (a fifth); panel art around it has none.
fn find_portrait(img: &RgbaImage, label: &TextLine) -> Option<(u32, u32, u32, u32)> {
    let unit = label.h.max(8.0);
    let top = (label.y - unit * 20.0).max(0.0) as u32;
    let bottom = (label.y - unit * 0.5).max(1.0) as u32;
    let left = label.x.max(0.0) as u32;
    let right = ((label.x + unit * 60.0) as u32).min(img.width());
    if bottom <= top + 10 || right <= left + 10 {
        return None;
    }
    let black_share_col = |x: u32| (top..bottom).filter(|&y| is_black(img, x, y)).count() as f32 / (bottom - top) as f32;
    let cols: Vec<bool> = (left..right).map(|x| black_share_col(x) > 0.2).collect();
    // The longest run of black columns.
    let (mut best, mut run_start) = ((0usize, 0usize), None::<usize>);
    for (i, &b) in cols.iter().chain(std::iter::once(&false)).enumerate() {
        match (b, run_start) {
            (true, None) => run_start = Some(i),
            (false, Some(s)) => {
                if i - s > best.1 - best.0 {
                    best = (s, i);
                }
                run_start = None;
            }
            _ => {}
        }
    }
    // Grow the run over columns the animal fills: they still show some black
    // (above or below it), where panel art shows none.
    let (mut cx0, mut cx1) = (left + best.0 as u32, left + best.1 as u32);
    while cx0 > left && black_share_col(cx0 - 1) > 0.02 {
        cx0 -= 1;
    }
    while cx1 < right && black_share_col(cx1) > 0.02 {
        cx1 += 1;
    }
    if cx1 - cx0 < (unit * 10.0) as u32 {
        return None;
    }
    let black_share_row = |y: u32| (cx0..cx1).filter(|&x| is_black(img, x, y)).count() as f32 / (cx1 - cx0) as f32;
    let rows: Vec<u32> = (top..bottom).filter(|&y| black_share_row(y) > 0.2).collect();
    let (ry0, ry1) = (*rows.first()?, *rows.last()? + 1);
    if ry1 - ry0 < (unit * 5.0) as u32 {
        return None;
    }
    // Trim the empty black around the animal, keeping a margin. The box's
    // settings cog sits in its top-right corner: not part of the animal.
    let cog = (unit * 3.0) as u32;
    let (mut ax0, mut ay0, mut ax1, mut ay1) = (cx1, ry1, cx0, ry0);
    for y in ry0..ry1 {
        for x in cx0..cx1 {
            let in_cog = x + cog >= cx1 && y < ry0 + cog;
            if !in_cog && !is_black(img, x, y) {
                ax0 = ax0.min(x);
                ay0 = ay0.min(y);
                ax1 = ax1.max(x + 1);
                ay1 = ay1.max(y + 1);
            }
        }
    }
    if ax0 >= ax1 || ay0 >= ay1 {
        return Some((cx0, ry0, cx1 - cx0, ry1 - ry0));
    }
    let pad = (unit * 1.5) as u32;
    let (x0, y0) = (ax0.saturating_sub(pad).max(cx0), ay0.saturating_sub(pad).max(ry0));
    let (x1, y1) = ((ax1 + pad).min(cx1), (ay1 + pad).min(ry1));
    Some((x0, y0, x1 - x0, y1 - y0))
}

#[cfg(windows)]
fn ocr(img: &RgbaImage) -> Result<Vec<TextLine>, String> {
    use windows::Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap};
    use windows::Media::Ocr::OcrEngine;
    use windows::Storage::Streams::DataWriter;

    let err = |e: windows::core::Error| format!("OCR failed: {e}");
    // OCR wants BGRA.
    let mut bgra = img.as_raw().clone();
    for px in bgra.chunks_exact_mut(4) {
        px.swap(0, 2);
    }
    let writer = DataWriter::new().map_err(err)?;
    writer.WriteBytes(&bgra).map_err(err)?;
    let buffer = writer.DetachBuffer().map_err(err)?;
    let bitmap = SoftwareBitmap::CreateCopyFromBuffer(&buffer, BitmapPixelFormat::Bgra8, img.width() as i32, img.height() as i32)
        .map_err(err)?;
    let engine = OcrEngine::TryCreateFromUserProfileLanguages().map_err(err)?;
    let result = engine.RecognizeAsync(&bitmap).map_err(err)?.join().map_err(err)?;
    let mut out = Vec::new();
    for line in result.Lines().map_err(err)? {
        let (mut x0, mut y0, mut x1, mut y1) = (f32::MAX, f32::MAX, f32::MIN, f32::MIN);
        for word in line.Words().map_err(err)? {
            let r = word.BoundingRect().map_err(err)?;
            x0 = x0.min(r.X);
            y0 = y0.min(r.Y);
            x1 = x1.max(r.X + r.Width);
            y1 = y1.max(r.Y + r.Height);
        }
        if x0 > x1 {
            continue;
        }
        out.push(TextLine { text: line.Text().map_err(err)?.to_string(), x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
    }
    Ok(out)
}

#[cfg(not(windows))]
fn ocr(_img: &RgbaImage) -> Result<Vec<TextLine>, String> {
    Err("Reading the stable panel needs Windows for now.".into())
}
