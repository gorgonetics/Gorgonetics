//! Read the game's stable panel from a screenshot (appearance study, design
//! §1c): the animal open in the stable, its portrait, and the text beside
//! it (name, parents, attributes), and the Genetics window beside it. Text
//! is read with ocrs (pure Rust, models embedded), so it works on every
//! desktop platform; the gene grid is read from pixel shapes, not OCR.
//!
//! The panel is found by its "Name:" label rather than a fixed position, so
//! a moved panel or another UI scale still works. Everything is sized from
//! that label's height.

use serde::Serialize;
use std::path::{Path, PathBuf};
use xcap::image::{imageops, RgbaImage};

/// One time step of the recognition model's output: its likeliest labels,
/// most likely first, each with its log-probability. "" is CTC's blank.
pub type Step = Vec<(String, f32)>;

#[derive(Serialize, Clone, Debug, Default)]
pub struct TextLine {
    pub text: String,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    /// What the model saw, step by step (see `line_steps`), for lines that
    /// can hold a name: lets the app score each pet's name against the
    /// pixels instead of the one string the model settled on.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub steps: Option<Vec<Step>>,
}

#[derive(Serialize)]
pub struct StablePanel {
    /// Lines read from the panel, in the panel crop's pixels.
    pub lines: Vec<TextLine>,
    /// File name under the captures folder of the cropped portrait, if the
    /// black preview box was found.
    pub portrait: Option<String>,
    /// The Genetics window, when it is open beside the panel.
    pub genetics: Option<GeneticsRead>,
    /// "male" or "female", from the symbol on the Husbandry row, when its
    /// shape could be told (see `panel_gender`).
    pub gender: Option<&'static str>,
}

#[derive(Serialize, Debug)]
pub struct GeneticsRead {
    /// The name in the window title ("Genetics for: <name>").
    pub name: String,
    /// The model's steps for the name alone (the "Genetics for:" before it cut off).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name_steps: Option<Vec<Step>>,
    /// Genes drawn in red, as `35B4`: row, column letter, position.
    pub mutated: Vec<String>,
    /// Grid rows and symbols found, to judge a partial read.
    pub rows: usize,
    pub columns: usize,
    pub symbols: usize,
    /// The genome as the grid shows it, one string per chromosome row in the
    /// gene file's letters: D filled, R hollow, x hollow with a centre dot,
    /// ? the game's unknown gene, _ a cell that could not be read. Lets players without the gene-file export import too.
    pub genome: Vec<String>,
}

/// Find the game window, capture it, and read the stable panel.
pub fn read_stable_panel(captures: &Path) -> Result<StablePanel, String> {
    prune_captures(captures);
    read_panel(&capture_game()?.0, captures)
}

/// Read the stable panel from a captured frame.
pub fn read_panel(frame: &RgbaImage, captures: &Path) -> Result<StablePanel, String> {
    let full = first_words(frame)?;
    let genetics = read_genetics(frame, &full);
    let label = full
        .iter()
        .find(|l| l.text.trim_end_matches(':').trim().eq_ignore_ascii_case("name") && l.text.contains(':'))
        .or_else(|| full.iter().find(|l| l.text.trim().eq_ignore_ascii_case("name:")))
        .cloned();
    let Some(label) = label else {
        return match genetics {
            Some(g) => Ok(StablePanel { lines: Vec::new(), portrait: None, genetics: Some(g), gender: None }),
            None => Err("No stable panel found. Open an animal in the stable (View Stable) and try again.".into()),
        };
    };
    let unit = label.h.max(8.0);

    // The panel: from just left of the labels to the value column's end, and
    // down to the last attribute: about 32 label heights with a loose label
    // box; ocrs boxes are tight (11-14 px at 1080p), so allow 44. Taking in a
    // little more (the buttons below) does no harm. Read at native size:
    // ocrs did best there on real captures (2x misread "44" as "MA").
    let x0 = (label.x - unit).max(0.0) as u32;
    let y0 = (label.y - unit).max(0.0) as u32;
    let x1 = ((label.x + unit * 46.0) as u32).min(frame.width());
    let y1 = ((label.y + unit * 44.0) as u32).min(frame.height());
    let panel = imageops::crop_imm(frame, x0, y0, x1 - x0, y1 - y0).to_image();
    let mut lines = ocr_with_steps(&panel, panel_name_lines)?;
    recover_lone_values(&panel, &mut lines);
    let gender = panel_gender(&panel, &lines);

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
    Ok(StablePanel { lines, portrait, genetics, gender })
}

/// A strongly coloured pixel: the gender symbol, not the panel's white and
/// grey text or its dark brown background.
fn is_vivid(p: &xcap::image::Rgba<u8>) -> bool {
    let (mx, mn) = (p[0].max(p[1]).max(p[2]), p[0].min(p[1]).min(p[2]));
    mx >= 100 && mx - mn >= 80
}

/// The animal's gender from the symbol the panel draws on its Husbandry
/// row, before the text (a green ♀ on a female). Told by shape, not colour:
/// ♀ is a ring over a cross, taller than wide, with a thin stem at the
/// bottom middle; ♂ is a ring at the bottom left with an arrow out to the
/// top right, so its top-left corner is empty. Only the female's symbol has
/// been seen on real captures; the male test shape is drawn to the usual ♂.
/// None when there is no such row, no coloured shape, or neither fits.
pub fn panel_gender(panel: &RgbaImage, lines: &[TextLine]) -> Option<&'static str> {
    let label = lines.iter().find(|l| {
        let t: String = l.text.to_lowercase().chars().filter(|c| c.is_ascii_alphabetic()).collect();
        t.starts_with("husb") || t.contains("usbandry")
    })?;
    let unit = label.h.max(8.0);
    let x0 = (label.x + label.w).max(0.0) as u32;
    let x1 = ((label.x + label.w + unit * 8.0) as u32).min(panel.width());
    let y0 = (label.y - unit).max(0.0) as u32;
    let y1 = ((label.y + unit * 2.0) as u32).min(panel.height());
    if x1 <= x0 || y1 <= y0 {
        return None;
    }
    // The largest 8-connected patch of vivid pixels.
    let (w, h) = (x1 - x0, y1 - y0);
    let mut seen = vec![false; (w * h) as usize];
    let mut best: Vec<(u32, u32)> = Vec::new();
    for sy in 0..h {
        for sx in 0..w {
            let i = (sy * w + sx) as usize;
            if seen[i] || !is_vivid(panel.get_pixel(x0 + sx, y0 + sy)) {
                continue;
            }
            seen[i] = true;
            let mut stack = vec![(sx, sy)];
            let mut patch = Vec::new();
            while let Some((x, y)) = stack.pop() {
                patch.push((x, y));
                for dy in -1i32..=1 {
                    for dx in -1i32..=1 {
                        let (nx, ny) = (x as i32 + dx, y as i32 + dy);
                        if nx < 0 || ny < 0 || nx >= w as i32 || ny >= h as i32 {
                            continue;
                        }
                        let j = (ny as u32 * w + nx as u32) as usize;
                        if !seen[j] && is_vivid(panel.get_pixel(x0 + nx as u32, y0 + ny as u32)) {
                            seen[j] = true;
                            stack.push((nx as u32, ny as u32));
                        }
                    }
                }
            }
            if patch.len() > best.len() {
                best = patch;
            }
        }
    }
    let (bx0, bx1) = (best.iter().map(|p| p.0).min()?, best.iter().map(|p| p.0).max()? + 1);
    let (by0, by1) = (best.iter().map(|p| p.1).min()?, best.iter().map(|p| p.1).max()? + 1);
    let (bw, bh) = ((bx1 - bx0) as f32, (by1 - by0) as f32);
    // Big enough to be a symbol the size of the text, not a stray pixel.
    if bh < unit * 0.6 || bw < 4.0 || best.len() < 12 {
        return None;
    }
    // Each row's leftmost and rightmost pixel, as shares of the width.
    let rows: Vec<(f32, f32)> = (by0..by1)
        .filter_map(|y| {
            let xs = best.iter().filter(|p| p.1 == y).map(|p| p.0);
            let (l, r) = xs.fold((u32::MAX, 0), |(l, r), x| (l.min(x), r.max(x + 1)));
            (l < r).then(|| ((l - bx0) as f32 / bw, (r - bx0) as f32 / bw))
        })
        .collect();
    let (first, last) = (*rows.first()?, *rows.last()?);
    let mid = |r: (f32, f32)| (r.0 + r.1) / 2.0;
    let aspect = bh / bw;
    // ♀: a ring as wide as the symbol, and the stem ending narrow, in the middle.
    let top_half_wide = rows[..rows.len() / 2].iter().any(|r| r.1 - r.0 >= 0.75);
    if aspect >= 1.2 && top_half_wide && last.1 - last.0 <= 0.45 && (0.3..=0.7).contains(&mid(last)) {
        return Some("female");
    }
    // ♂: the arrow's tip alone at the top right, the ring's bottom left of the middle.
    if (0.75..=1.33).contains(&aspect) && first.0 >= 0.5 && mid(last) < 0.55 {
        return Some("male");
    }
    None
}

/// Move a capture into a pet's image folder; returns its new file name.
/// Below this, a new portrait shows the same view as one already saved.
/// Measured: the same animal re-read seconds or minutes apart (idle
/// movement, crop a pixel off) scores 0.8-5.0; different animals 12 and up.
pub const SAME_PORTRAIT: f32 = 8.0;

#[derive(Serialize, Debug)]
pub struct Attached {
    /// The file now in the pet's images, or None when it was a duplicate.
    pub filename: Option<String>,
    /// The saved portrait it matched, when skipped.
    pub same_as: Option<String>,
}

/// Move a captured portrait into a pet's images, unless one of its saved
/// stable portraits already shows the same view (then it is discarded).
pub fn attach(captures: &Path, images: &Path, name: &str) -> Result<Attached, String> {
    if name.contains(['/', '\\']) || name.contains("..") {
        return Err("invalid capture name".into());
    }
    let source = captures.join(name);
    if let Ok(new) = xcap::image::open(&source).map(|i| i.to_rgba8()) {
        let saved = std::fs::read_dir(images).into_iter().flatten().flatten();
        for entry in saved {
            let file = entry.file_name().to_string_lossy().into_owned();
            if !file.starts_with("stable-") {
                continue;
            }
            let Ok(old) = xcap::image::open(entry.path()).map(|i| i.to_rgba8()) else { continue };
            if portrait_difference(&new, &old) < SAME_PORTRAIT {
                let _ = std::fs::remove_file(&source);
                return Ok(Attached { filename: None, same_as: Some(file) });
            }
        }
    }
    std::fs::create_dir_all(images).map_err(|e| e.to_string())?;
    let target = format!("stable-{name}");
    std::fs::rename(&source, images.join(&target)).map_err(|e| e.to_string())?;
    Ok(Attached { filename: Some(target), same_as: None })
}

/// How different two portraits look, 0 (same) to 255: both shrunk to a
/// small greyscale thumbnail and compared pixel by pixel, so the animal's
/// idle movement counts for little and a turned camera for a lot. Crops of
/// clearly different shape count as entirely different.
pub fn portrait_difference(a: &RgbaImage, b: &RgbaImage) -> f32 {
    let ratio = |i: &RgbaImage| i.width() as f32 / i.height().max(1) as f32;
    if (ratio(a) / ratio(b) - 1.0).abs() > 0.25 {
        return 255.0;
    }
    const N: u32 = 24;
    let thumb = |i: &RgbaImage| {
        let small = imageops::resize(i, N, N, imageops::FilterType::Triangle);
        small.pixels().map(|p| (p[0] as f32 + p[1] as f32 + p[2] as f32) / 3.0).collect::<Vec<f32>>()
    };
    let (ta, tb) = (thumb(a), thumb(b));
    // The crop is trimmed to the animal, so the same view can land a
    // pixel or two off between reads: take the best of small shifts.
    let n = N as i32;
    let mut best = f32::MAX;
    for dx in -2..=2 {
        for dy in -2..=2 {
            let (mut sum, mut count) = (0.0, 0);
            for y in 0..n {
                for x in 0..n {
                    let (u, v) = (x + dx, y + dy);
                    if u < 0 || v < 0 || u >= n || v >= n {
                        continue;
                    }
                    sum += (ta[(y * n + x) as usize] - tb[(v * n + u) as usize]).abs();
                    count += 1;
                }
            }
            best = best.min(sum / count as f32);
        }
    }
    best
}

/// Attribute names on the stable panel (horse and bee/wasp).
const ATTRIBUTE_WORDS: [&str; 9] = [
    "temperament",
    "ferocity",
    "toughness",
    "ruggedness",
    "enthusiasm",
    "friendliness",
    "intelligence",
    "virility",
    "fertility",
];

/// An attribute label with no number beside it: the value was missed
/// (Windows OCR, used before ocrs, dropped a lone "0"; ocrs has not so far).
/// Re-read just that value cell, its glyphs written twice, and add what it
/// finds as a line. Kept as a fallback.
fn recover_lone_values(panel: &RgbaImage, lines: &mut Vec<TextLine>) {
    let has_digit = |t: &str| t.chars().any(|c| c.is_ascii_digit());
    let mut found = Vec::new();
    for label in lines.iter() {
        let word = label.text.trim().to_lowercase();
        if !ATTRIBUTE_WORDS.contains(&word.as_str()) {
            continue;
        }
        let beside = lines.iter().any(|l| has_digit(&l.text) && (l.y - label.y).abs() < label.h);
        if beside {
            continue;
        }
        // The value column starts where the other values do.
        let column = lines
            .iter()
            .filter(|l| l.text.trim().chars().all(|c| c.is_ascii_digit() || c == '+') && has_digit(&l.text))
            .map(|l| l.x)
            .fold(f32::MAX, f32::min);
        let x0 = if column < f32::MAX { column - label.h } else { label.x + label.w + label.h };
        let (x0, y0) = (x0.max(0.0) as u32, (label.y - label.h * 0.5).max(0.0) as u32);
        let w = ((label.h * 6.0) as u32).min(panel.width().saturating_sub(x0));
        let h = ((label.h * 2.0) as u32).min(panel.height().saturating_sub(y0));
        if w == 0 || h == 0 {
            continue;
        }
        let cell = imageops::crop_imm(panel, x0, y0, w, h).to_image();
        // OCR ignores a single character standing alone (a clean "0" at any
        // size reads as nothing). Trimmed to its glyph and written twice,
        // "0" becomes "00", which it reads; the value is the first half.
        let lit = |x: u32, y: u32| {
            let p = cell.get_pixel(x, y);
            (p[0] as u32 + p[1] as u32 + p[2] as u32) / 3 > 140
        };
        let cols: Vec<u32> = (0..w).filter(|&x| (0..h).any(|y| lit(x, y))).collect();
        let rws: Vec<u32> = (0..h).filter(|&y| (0..w).any(|x| lit(x, y))).collect();
        let (Some(&gx0), Some(&gx1), Some(&gy0), Some(&gy1)) = (cols.first(), cols.last(), rws.first(), rws.last()) else {
            continue;
        };
        let glyph = imageops::crop_imm(&cell, gx0, gy0, gx1 - gx0 + 1, gy1 - gy0 + 1).to_image();
        let (gw, gh) = (glyph.width(), glyph.height());
        let gap = (gw / 4).max(1);
        let bg = *cell.get_pixel(0, 0);
        let mut pair = RgbaImage::from_pixel(gw * 2 + gap + gh * 2, gh * 3, bg);
        imageops::overlay(&mut pair, &glyph, gh as i64, gh as i64);
        imageops::overlay(&mut pair, &glyph, (gh + gw + gap) as i64, gh as i64);
        let big = imageops::resize(&pair, pair.width() * 3, pair.height() * 3, imageops::FilterType::CatmullRom);
        if let Ok(read) = ocr(&big) {
            // Without neighbours to give context, OCR reads digits as their
            // look-alike letters ("00" as "oo").
            let digits: String = read
                .iter()
                .flat_map(|l| l.text.chars())
                .filter_map(|c| match c {
                    'o' | 'O' => Some('0'),
                    'l' | 'I' | 'i' | '|' => Some('1'),
                    c if c.is_ascii_digit() => Some(c),
                    _ => None,
                })
                .collect();
            let half = digits.len() / 2;
            // Two copies of one value: both halves must agree.
            if digits.len() % 2 == 0 && half > 0 && digits[..half] == digits[half..] {
                found.push(TextLine {
                    text: digits[..half].to_string(),
                    x: x0 as f32,
                    y: label.y,
                    w: w as f32,
                    h: label.h,
                    steps: None,
                });
            }
        }
    }
    lines.extend(found);
}

pub fn captures_dir(cache: PathBuf) -> PathBuf {
    cache.join("captures")
}

/// Captures older than this were never attached to a pet (no match, portrait
/// switched off, a duplicate view) and are only taking space.
const CAPTURE_MAX_AGE: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

/// Delete captures older than `CAPTURE_MAX_AGE`. Best effort: errors are ignored.
pub fn prune_captures(captures: &Path) {
    let Ok(entries) = std::fs::read_dir(captures) else {
        return;
    };
    let now = std::time::SystemTime::now();
    for entry in entries.flatten() {
        let old = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| now.duration_since(t).ok())
            .is_some_and(|age| age > CAPTURE_MAX_AGE);
        if old && entry.file_type().is_ok_and(|t| t.is_file()) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

fn now_millis() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// The visible Project Gorgon window, captured. An exact title wins over
/// titles that merely contain it (a browser tab on the wiki, say). Returns
/// the title too, so the player can see which window was taken.
pub fn capture_game() -> Result<(RgbaImage, String), String> {
    let windows = xcap::Window::all().map_err(|e| format!("could not list windows: {e}"))?;
    let mut candidates: Vec<(bool, String, xcap::Window)> = Vec::new();
    for w in windows {
        let title = w.title().unwrap_or_default();
        if !title.to_lowercase().contains("project gorgon") || w.is_minimized().unwrap_or(true) {
            continue;
        }
        candidates.push((title.trim() == "Project Gorgon", title, w));
    }
    candidates.sort_by_key(|(exact, _, _)| !*exact);
    let (_, title, window) = candidates
        .into_iter()
        .next()
        .ok_or("No visible Project Gorgon window found. Is the game running and not minimised?")?;
    let image = window
        .capture_image()
        .map_err(|e| format!("could not capture the game window: {e}"))?;
    Ok((image, title))
}

/// The preview box is one flat dark shade, but not the same one everywhere:
/// 0,0,0 in one stable, 13,11,10 in another, 22,20,17 behind an unborn foal.
/// The darkest panel art around it is about 27,23,22. Take the commonest
/// shade darker than that in the search area as the box's.
fn box_shade(img: &RgbaImage, xs: std::ops::Range<u32>, ys: std::ops::Range<u32>) -> Option<[u8; 3]> {
    let mut counts: std::collections::HashMap<[u8; 3], u32> = std::collections::HashMap::new();
    for y in ys.step_by(2) {
        for x in xs.clone().step_by(2) {
            let p = img.get_pixel(x, y);
            if p[0] < 26 && p[1] < 26 && p[2] < 26 {
                *counts.entry([p[0], p[1], p[2]]).or_default() += 1;
            }
        }
    }
    counts.into_iter().max_by_key(|&(_, n)| n).map(|(c, _)| c)
}

fn is_black(img: &RgbaImage, shade: [u8; 3], x: u32, y: u32) -> bool {
    let p = img.get_pixel(x, y);
    // Flat: the panel border next to it is only 3 to 5 shades lighter.
    (0..3).all(|i| p[i].abs_diff(shade[i]) <= 2)
}

/// The black preview box above the "Name:" label: the longest run of columns,
/// then the rows, with a fair share of pure black. The animal covers much of
/// the box, so the share is low (a fifth); panel art around it has none.
pub fn find_portrait(img: &RgbaImage, label: &TextLine) -> Option<(u32, u32, u32, u32)> {
    let unit = label.h.max(8.0);
    let top = (label.y - unit * 20.0).max(0.0) as u32;
    let bottom = (label.y - unit * 0.5).max(1.0) as u32;
    let left = label.x.max(0.0) as u32;
    let right = ((label.x + unit * 60.0) as u32).min(img.width());
    if bottom <= top + 10 || right <= left + 10 {
        return None;
    }
    let shade = box_shade(img, left..right, top..bottom)?;
    let black_share_col = |x: u32| (top..bottom).filter(|&y| is_black(img, shade, x, y)).count() as f32 / (bottom - top) as f32;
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
    let black_share_row = |y: u32| (cx0..cx1).filter(|&x| is_black(img, shade, x, y)).count() as f32 / (cx1 - cx0) as f32;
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
            if !in_cog && !is_black(img, shade, x, y) {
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

/// The OCR engine (ocrs, pure Rust; models embedded, CC-BY-SA 4.0, see
/// resources/ocr/README.md). Loaded once, on first use.
fn engine() -> Result<&'static ocrs::OcrEngine, String> {
    static ENGINE: std::sync::OnceLock<Result<ocrs::OcrEngine, String>> = std::sync::OnceLock::new();
    ENGINE
        .get_or_init(|| {
            let load = |bytes: &'static [u8]| rten::Model::load_static_slice(bytes).map_err(|e| e.to_string());
            ocrs::OcrEngine::new(ocrs::OcrEngineParams {
                detection_model: Some(load(include_bytes!("../resources/ocr/text-detection.onnx"))?),
                recognition_model: Some(load(RECOGNITION_MODEL)?),
                ..Default::default()
            })
            .map_err(|e| e.to_string())
        })
        .as_ref()
        .map_err(|e| format!("OCR unavailable: {e}"))
}

type Rects = Vec<rten_imageproc::RotatedRect>;

/// Detected words grouped into lines, each line split where a gap wider
/// than its height separates two columns (the stable list, the labels and
/// the values sit side by side and ocrs would join them into one line).
fn segments(engine: &ocrs::OcrEngine, input: &ocrs::OcrInput) -> Result<Vec<Rects>, String> {
    use rten_imageproc::BoundingRect;
    let words = engine.detect_words(input).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for line in engine.find_text_lines(input, &words) {
        let mut current: Rects = Vec::new();
        let mut right = f32::MIN;
        for word in line {
            let r = word.bounding_rect();
            if !current.is_empty() && r.left() - right > r.height() * 1.2 {
                out.push(std::mem::take(&mut current));
            }
            right = r.right();
            current.push(word);
        }
        if !current.is_empty() {
            out.push(current);
        }
    }
    Ok(out)
}

/// The recognition model's labels: label `i + 1` is the `i`th character
/// here, 0 is CTC's blank. ocrs's default alphabet, which its published
/// model was trained with. ocrs writes the euro sign as "E" (the label
/// before "A"); here it is "€", so that label never counts as a real E.
const ALPHABET: &str = " 0123456789!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~€ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/// The recognition model, embedded once: both the engine and
/// `recognition_model` load it from these bytes.
static RECOGNITION_MODEL: &[u8] = include_bytes!("../resources/ocr/text-recognition.onnx");

/// Labels kept per step. A name's character is nearly always among the
/// model's top few; the rest share what probability is left.
const TOP_K: usize = 6;

/// The recognition model on its own, to read its raw output: ocrs decodes it
/// to one string and keeps nothing else. Same embedded bytes as the engine's.
fn recognition_model() -> Result<&'static rten::Model, String> {
    static MODEL: std::sync::OnceLock<Result<rten::Model, String>> = std::sync::OnceLock::new();
    MODEL
        .get_or_init(|| {
            rten::Model::load_static_slice(RECOGNITION_MODEL).map_err(|e| e.to_string())
        })
        .as_ref()
        .map_err(|e| format!("OCR unavailable: {e}"))
}

/// What the recognition model sees along a line: for each time step (a few
/// pixels of the line, left to right), its likeliest labels with their
/// log-probabilities. The line image is prepared exactly as ocrs prepares
/// it, and padded the same way, so the output is what ocrs decoded.
fn line_steps(engine: &ocrs::OcrEngine, input: &ocrs::OcrInput, rects: &Rects) -> Result<Vec<Step>, String> {
    use rten_tensor::prelude::*;
    use rten_tensor::NdTensor;
    let line = engine.prepare_recognition_input(input, rects).map_err(|e| e.to_string())?;
    let [h, w] = line.shape();
    // ocrs pads each batch to a multiple of 50 with black (-0.5).
    let padded = w.next_multiple_of(50);
    let mut batch = NdTensor::<f32, 4>::full([1, 1, h, padded], -0.5);
    batch.slice_mut((0, 0, .., ..w)).copy_from(&line);
    let out: NdTensor<f32, 3> = recognition_model()?
        .run_one(batch.into(), None)
        .map_err(|e| e.to_string())?
        .try_into()
        .map_err(|e: rten::TryFromValueError| e.to_string())?;
    // [seq, batch, label] log-probabilities. Steps past the line's own
    // width read the padding: drop them.
    let [seq, _, labels] = out.shape();
    let used = (w * seq).div_ceil(padded).min(seq);
    let alphabet: Vec<char> = ALPHABET.chars().collect();
    let label = |c: usize| if c == 0 { String::new() } else { alphabet.get(c - 1).map(|ch| ch.to_string()).unwrap_or_default() };
    Ok((0..used)
        .map(|t| {
            let mut row: Vec<(usize, f32)> = (0..labels).map(|c| (c, out[[t, 0, c]])).collect();
            row.sort_by(|a, b| b.1.total_cmp(&a.1));
            row.truncate(TOP_K);
            row.into_iter().map(|(c, lp)| (label(c), lp)).collect()
        })
        .collect())
}

/// Steps after the first letter or digit that follows `marker` in what the
/// steps spell (case ignored): the name alone, from a line that starts with
/// a label ("Genetics for: <name>"). None when the marker is not there.
pub fn steps_after(steps: &[Step], marker: &str) -> Option<Vec<Step>> {
    // CTC's greedy reading, with the step each character comes from.
    let mut spelt: Vec<(char, usize)> = Vec::new();
    let mut prev = "";
    for (t, s) in steps.iter().enumerate() {
        let top = s.first().map_or("", |l| l.0.as_str());
        if top != prev {
            if let Some(c) = top.chars().next() {
                spelt.push((c, t));
            }
        }
        prev = top;
    }
    // Matched by character, not byte: "€" is one label but three bytes.
    let text: Vec<char> = spelt.iter().map(|(c, _)| c.to_ascii_lowercase()).collect();
    let marker: Vec<char> = marker.to_ascii_lowercase().chars().collect();
    let at = text.windows(marker.len()).position(|w| w == marker.as_slice())? + marker.len();
    let j = at + spelt[at..].iter().position(|(c, _)| c.is_alphanumeric())?;
    // Start just after the character before it (all its steps: a wide ":"
    // can span two or three), keeping the blanks that lead into the name.
    let top = |t: usize| steps[t].first().map_or("", |l| l.0.as_str());
    let start = if j == 0 {
        0
    } else {
        let (prev, mut t) = (spelt[j - 1].1, spelt[j - 1].1 + 1);
        while t < spelt[j].1 && top(t) == top(prev) {
            t += 1;
        }
        t
    };
    Some(steps[start..].to_vec())
}

/// Which lines get the model's steps, given all the lines read.
type StepsFor = fn(&[TextLine]) -> Vec<bool>;

/// On the stable panel, the lines that hold a pet's name: the values of
/// Name, Father and Mother (and the label's own line, which OCR sometimes
/// reads with the value). Running the model again costs about 25 ms a line,
/// so the rest of the panel goes without.
fn panel_name_lines(lines: &[TextLine]) -> Vec<bool> {
    let is_label = |l: &TextLine| {
        let t: String = l.text.to_lowercase().chars().filter(|c| c.is_ascii_alphabetic()).collect();
        ["name", "father", "mother"].iter().any(|w| t.starts_with(w))
    };
    let labels: Vec<&TextLine> = lines.iter().filter(|l| is_label(l)).collect();
    lines
        .iter()
        .map(|l| {
            let value_inline = l.text.split_once(':').is_some_and(|(_, v)| v.chars().any(|c| c.is_alphanumeric()));
            (is_label(l) && value_inline)
                || labels.iter().any(|lab| {
                    let mid = |x: &TextLine| x.y + x.h / 2.0;
                    l.x > lab.x + lab.w && (mid(l) - mid(lab)).abs() < lab.h.max(l.h) * 0.6
                })
        })
        .collect()
}

fn recognise(
    engine: &ocrs::OcrEngine,
    input: &ocrs::OcrInput,
    lines: &[Rects],
    steps_for: Option<StepsFor>,
) -> Result<Vec<TextLine>, String> {
    use ocrs::TextItem;
    let texts = engine.recognize_text(input, lines).map_err(|e| e.to_string())?;
    let (mut out, rects): (Vec<TextLine>, Vec<&Rects>) = texts
        .into_iter()
        .zip(lines)
        .filter_map(|(line, rects)| {
            let line = line?;
            let text = line.to_string().trim().to_string();
            if text.is_empty() {
                return None;
            }
            let r = line.bounding_rect();
            let l = TextLine { text, x: r.left() as f32, y: r.top() as f32, w: r.width() as f32, h: r.height() as f32, steps: None };
            Some((l, rects))
        })
        .unzip();
    if let Some(pick) = steps_for {
        for (i, wanted) in pick(&out).into_iter().enumerate() {
            if wanted {
                out[i].steps = line_steps(engine, input, rects[i]).ok();
            }
        }
    }
    Ok(out)
}

fn prepare(img: &RgbaImage) -> Result<(&'static ocrs::OcrEngine, ocrs::OcrInput), String> {
    let engine = engine()?;
    let rgb = xcap::image::DynamicImage::ImageRgba8(img.clone()).into_rgb8();
    let source = ocrs::ImageSource::from_bytes(rgb.as_raw(), rgb.dimensions()).map_err(|e| e.to_string())?;
    let input = engine.prepare_input(source).map_err(|e| e.to_string())?;
    Ok((engine, input))
}

/// Text lines in an image, each with its bounding box in image pixels.
pub fn ocr(img: &RgbaImage) -> Result<Vec<TextLine>, String> {
    let (engine, input) = prepare(img)?;
    let lines = segments(engine, &input)?;
    recognise(engine, &input, &lines, None)
}

/// As `ocr`, with the model's steps on the lines `steps_for` picks.
fn ocr_with_steps(img: &RgbaImage, steps_for: StepsFor) -> Result<Vec<TextLine>, String> {
    let (engine, input) = prepare(img)?;
    let lines = segments(engine, &input)?;
    recognise(engine, &input, &lines, Some(steps_for))
}

/// Only the first word of each line, read on its own: enough to find the
/// labels a read starts from ("Name:", "Genetics") in a whole screen. Reading
/// every line would also read the 48 rows of the gene grid, several times
/// slower.
pub fn first_words(img: &RgbaImage) -> Result<Vec<TextLine>, String> {
    let (engine, input) = prepare(img)?;
    // The labels are light text on the game's dark panels; the gene grid
    // and the 3D view are not. Skip words on a light background (the grid's
    // hundreds of symbol groups) before reading anything.
    let dark_behind = |w: &rten_imageproc::RotatedRect| {
        use rten_imageproc::BoundingRect;
        let r = w.bounding_rect();
        let (x0, y0) = (r.left().max(0.0) as u32, r.top().max(0.0) as u32);
        let (x1, y1) = ((r.right() as u32).min(img.width()), (r.bottom() as u32).min(img.height()));
        let mut lum: Vec<u32> = Vec::new();
        for y in (y0..y1).step_by(2) {
            for x in (x0..x1).step_by(2) {
                let p = img.get_pixel(x, y);
                lum.push((p[0] as u32 + p[1] as u32 + p[2] as u32) / 3);
            }
        }
        lum.sort_unstable();
        // Bold text can fill most of a tight word box, so judge the
        // background by the darker pixels: the 20th percentile. On the grid
        // even those are beige (~130); on a panel they are near black.
        lum.get(lum.len() / 5).is_some_and(|&m| m < 90)
    };
    let firsts: Vec<Rects> = segments(engine, &input)?
        .into_iter()
        .filter_map(|l| l.into_iter().next())
        .filter(dark_behind)
        .map(|w| vec![w])
        .collect();
    recognise(engine, &input, &firsts, None)
}

/// A grid cell where a symbol blob was found, before its letter is read.
const PLACED: char = '*';
/// A cell inside a row where no symbol could be read.
const UNREAD: char = '_';

fn is_bright(p: &xcap::image::Rgba<u8>) -> bool {
    (p[0] > 200 && p[1] > 200 && p[2] > 200) || is_red(p)
}

/// Mutated genes are drawn red (≈ rgb 198,102,79 on the beige grid).
fn is_red(p: &xcap::image::Rgba<u8>) -> bool {
    p[0] > 150 && p[0] as i32 - p[1] as i32 > 60 && p[0] as i32 - p[2] as i32 > 60
}

/// Group sorted values into clusters no wider than `gap` apart; returns each
/// cluster's mean.
fn clusters(mut values: Vec<f32>, gap: f32) -> Vec<f32> {
    values.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let mut out: Vec<(f32, usize)> = Vec::new();
    for v in values {
        match out.last_mut() {
            Some((sum, n)) if v - *sum / *n as f32 <= gap => {
                *sum += v;
                *n += 1;
            }
            _ => out.push((v, 1)),
        }
    }
    out.into_iter().map(|(s, n)| s / n as f32).collect()
}

fn nearest(centres: &[f32], v: f32) -> usize {
    centres
        .iter()
        .enumerate()
        .min_by(|a, b| (a.1 - v).abs().partial_cmp(&(b.1 - v).abs()).unwrap())
        .map(|(i, _)| i)
        .unwrap_or(0)
}

/// Read the Genetics window: its title names the animal, and its grid holds
/// one symbol per gene, four per column letter. Symbols are found as round
/// bright blobs (white, or red when mutated); rows and positions come from
/// where the blobs line up, so no fixed layout or UI scale is assumed.
fn read_genetics(frame: &RgbaImage, full: &[TextLine]) -> Option<GeneticsRead> {
    let title = full.iter().find(|l| l.text.to_lowercase().starts_with("genetics"))?;
    let unit = title.h.max(8.0);
    // At native size OCR splits the title and misreads the colon; re-read
    // the title bar at twice the size, then drop the "Genetics for" prefix.
    let (tx, ty) = (title.x.max(0.0) as u32, (title.y - unit * 0.5).max(0.0) as u32);
    let tw = ((unit * 40.0) as u32).min(frame.width().saturating_sub(tx));
    let th = ((unit * 2.0) as u32).min(frame.height().saturating_sub(ty));
    let bar = imageops::crop_imm(frame, tx, ty, tw, th).to_image();
    let bar = imageops::resize(&bar, tw * 2, th * 2, imageops::FilterType::CatmullRom);
    let mut text: Vec<TextLine> = ocr_with_steps(&bar, |lines| vec![true; lines.len()]).ok()?;
    text.sort_by(|a, b| a.x.partial_cmp(&b.x).unwrap());
    let joined = text.iter().map(|l| l.text.as_str()).collect::<Vec<_>>().join(" ");
    // The title's steps, left to right (OCR may split it into pieces), from
    // just after "for".
    let all_steps: Vec<Step> = text.iter().flat_map(|l| l.steps.clone().unwrap_or_default()).collect();
    let name_steps = steps_after(&all_steps, "for");
    // ASCII lower-casing keeps every byte where it is, so the index found
    // is valid in `joined` (full lower-casing can change byte lengths).
    let after = joined.to_ascii_lowercase().find("for").map(|i| &joined[i + 3..])?;
    let name = after.trim_start_matches(|c: char| !c.is_alphanumeric()).trim().to_string();
    if name.is_empty() {
        return None;
    }
    // The window is there; a grid that cannot be made out (covered, off
    // screen) still reports the window, with no rows, so the app can say so.
    let mut read = read_grid(frame, title, unit, name.clone()).unwrap_or(GeneticsRead {
        name,
        name_steps: None,
        mutated: Vec::new(),
        rows: 0,
        columns: 0,
        symbols: 0,
        genome: Vec::new(),
    });
    read.name_steps = name_steps;
    Some(read)
}

fn read_grid(frame: &RgbaImage, title: &TextLine, unit: f32, name: String) -> Option<GeneticsRead> {
    let (x0, y0) = (title.x.max(0.0) as u32, (title.y + unit * 2.0) as u32);
    let (x1, y1) = (frame.width(), frame.height());
    if y0 >= y1 || x0 >= x1 {
        return None;
    }
    let (w, h) = ((x1 - x0) as usize, (y1 - y0) as usize);
    let mut seen = vec![false; w * h];
    // (centre x, centre y, width, height, pixels, red pixels)
    let mut blobs: Vec<(f32, f32, u32, u32, usize, usize)> = Vec::new();
    for sy in 0..h {
        for sx in 0..w {
            if seen[sy * w + sx] || !is_bright(frame.get_pixel(x0 + sx as u32, y0 + sy as u32)) {
                continue;
            }
            let (mut minx, mut miny, mut maxx, mut maxy) = (sx, sy, sx, sy);
            let (mut n, mut red) = (0usize, 0usize);
            let mut stack = vec![(sx, sy)];
            seen[sy * w + sx] = true;
            while let Some((cx, cy)) = stack.pop() {
                let p = frame.get_pixel(x0 + cx as u32, y0 + cy as u32);
                n += 1;
                if is_red(p) {
                    red += 1;
                }
                minx = minx.min(cx);
                maxx = maxx.max(cx);
                miny = miny.min(cy);
                maxy = maxy.max(cy);
                for (dx, dy) in [(-1i32, 0i32), (1, 0), (0, -1), (0, 1)] {
                    let (nx, ny) = (cx as i32 + dx, cy as i32 + dy);
                    if nx < 0 || ny < 0 || nx as usize >= w || ny as usize >= h {
                        continue;
                    }
                    let (nx, ny) = (nx as usize, ny as usize);
                    if !seen[ny * w + nx] && is_bright(frame.get_pixel(x0 + nx as u32, y0 + ny as u32)) {
                        seen[ny * w + nx] = true;
                        stack.push((nx, ny));
                    }
                }
            }
            let (bw, bh) = ((maxx - minx + 1) as u32, (maxy - miny + 1) as u32);
            blobs.push((
                x0 as f32 + (minx + maxx) as f32 / 2.0,
                y0 as f32 + (miny + maxy) as f32 / 2.0,
                bw,
                bh,
                n,
                red,
            ));
        }
    }
    // Symbols: square blobs of the common symbol size. Text (row labels,
    // letters) is narrower or taller; a ringed symbol's centre dot is small.
    let square: Vec<_> = blobs
        .iter()
        .filter(|b| b.2 >= 6 && b.3 >= 6 && (b.2 as f32 / b.3 as f32 - 1.0).abs() < 0.2)
        .collect();
    let mut sizes: Vec<u32> = square.iter().map(|b| b.2.max(b.3)).collect();
    sizes.sort();
    let size = *sizes.get(sizes.len() / 2)? as f32;
    let symbols: Vec<_> = square
        .into_iter()
        .filter(|b| (b.2.max(b.3) as f32 - size).abs() <= size * 0.25)
        .collect();
    if symbols.len() < 8 {
        return None;
    }
    let rows = clusters(symbols.iter().map(|b| b.1).collect(), size * 0.5);
    let positions = clusters(symbols.iter().map(|b| b.0).collect(), size * 0.5);
    // Positions sit on a regular grid: four symbols `step` apart, then a wider
    // gap to the next letter. A position no row happens to show (hidden by
    // an overlay, say) must not shift the letters after it, so the index
    // comes from that grid, not from counting the positions found.
    let diffs: Vec<f32> = positions.windows(2).map(|w| w[1] - w[0]).collect();
    let mut small: Vec<f32> = diffs.iter().copied().filter(|d| *d < size * 2.0).collect();
    small.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let step = *small.get(small.len() / 2)?;
    let mut wide: Vec<f32> = diffs.iter().copied().filter(|d| *d > step * 1.4 && *d < step * 2.6).collect();
    wide.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let group = step * 3.0 + *wide.get(wide.len() / 2)?;
    let origin = positions[0];
    let index = |x: f32| -> usize {
        let rel = x - origin;
        let g = ((rel + step * 0.5) / group).floor().max(0.0);
        let within = ((rel - g * group) / step).round().clamp(0.0, 3.0);
        (g * 4.0 + within) as usize
    };
    let mut grid: Vec<Vec<char>> = vec![Vec::new(); rows.len()];
    for b in &symbols {
        let (r, p) = (nearest(&rows, b.1), index(b.0));
        let row = &mut grid[r];
        if row.len() <= p {
            row.resize(p + 1, UNREAD);
        }
        row[p] = PLACED;
    }
    // A thin ring over the textured background can break apart and be missed
    // as a blob. Look at the grid cell itself instead: a centre that is lit
    // is D or x (the ring between lit or not), a dark centre with a lit rim
    // is R, and a cell with nothing lit is past the row's end.
    // Where some row shows a symbol at that position, use the measured
    // centre; the grid formula drifts a few pixels by the right edge.
    // Elsewhere, step on from the nearest measured position to its left.
    let formula = |p: usize| origin + (p / 4) as f32 * group + (p % 4) as f32 * step;
    let centre_x = |p: usize| {
        positions
            .iter()
            .map(|&x| (index(x), x))
            .filter(|&(q, _)| q <= p)
            .max_by_key(|&(q, _)| q)
            .map_or(formula(p), |(q, x)| x + formula(p) - formula(q))
    };
    let lit = |x: f32, y: f32| -> bool {
        let (x, y) = (x.round() as i64, y.round() as i64);
        if x < 0 || y < 0 || x >= frame.width() as i64 || y >= frame.height() as i64 {
            return false;
        }
        let p = frame.get_pixel(x as u32, y as u32);
        let lum = (p[0] as u32 + p[1] as u32 + p[2] as u32) / 3;
        lum > 185 || is_red(p)
    };
    let share = |cx: f32, cy: f32, r0: f32, r1: f32| -> f32 {
        let (mut on, mut n) = (0, 0);
        for i in 0..32 {
            let a = i as f32 * std::f32::consts::TAU / 32.0;
            for r in [r0, (r0 + r1) / 2.0, r1] {
                n += 1;
                if lit(cx + r * a.cos(), cy + r * a.sin()) {
                    on += 1;
                }
            }
        }
        on as f32 / n as f32
    };
    // Letters from how lit the centre and the ring inside the rim are.
    // Measured on 3,058 symbols checked against their gene files:
    //   D  centre 1.00, inner ring 1.00
    //   R  centre 0.00, inner ring <= 0.28
    //   x  centre >= 0.79, inner ring 0.19-0.49
    // Anything else is a symbol that is none of these: the game's unknown
    // gene (a filled disc with a dark "?" on it, per Javier) reads as '?',
    // which is also what the gene file writes for it.
    // Share of the rim's lit samples that are red: a mutated symbol's rim is
    // drawn red, so this finds it from the cell even when its ring broke
    // apart and was never seen as a blob.
    let red_share = |cx: f32, cy: f32| -> f32 {
        let (mut lit_n, mut red) = (0, 0);
        for i in 0..32 {
            let a = i as f32 * std::f32::consts::TAU / 32.0;
            for r in [size * 0.38, size * 0.43, size * 0.48] {
                let (x, y) = ((cx + r * a.cos()).round() as i64, (cy + r * a.sin()).round() as i64);
                if x < 0 || y < 0 || x >= frame.width() as i64 || y >= frame.height() as i64 {
                    continue;
                }
                let p = frame.get_pixel(x as u32, y as u32);
                if is_red(p) {
                    red += 1;
                    lit_n += 1;
                } else if lit(x as f32, y as f32) {
                    lit_n += 1;
                }
            }
        }
        if lit_n == 0 { 0.0 } else { red as f32 / lit_n as f32 }
    };
    let classify = |cx: f32, cy: f32| -> Option<(char, bool)> {
        // The expected centre can be a pixel or two off (estimated from the
        // grid, which a thin ring does not forgive): centre on the offset
        // where the rim is brightest.
        let d = (size * 0.12).max(1.0);
        let (mut rim, mut cx, mut cy) = (share(cx, cy, size * 0.38, size * 0.48), cx, cy);
        let (x0, y0) = (cx, cy);
        for dx in [-d, -d / 2.0, 0.0, d / 2.0, d] {
            for dy in [-d, -d / 2.0, 0.0, d / 2.0, d] {
                let r = share(x0 + dx, y0 + dy, size * 0.38, size * 0.48);
                if r > rim {
                    (rim, cx, cy) = (r, x0 + dx, y0 + dy);
                }
            }
        }
        if rim < 0.4 {
            return None;
        }
        let centre = share(cx, cy, 0.0, size * 0.1);
        let inner = share(cx, cy, size * 0.18, size * 0.3);
        let letter = if centre >= 0.95 && inner >= 0.95 {
            'D'
        } else if centre < 0.1 && inner < 0.4 {
            'R'
        } else if centre > 0.6 && inner < 0.6 {
            'x'
        } else {
            '?'
        };
        Some((letter, red_share(cx, cy) >= 0.34))
    };
    // Rows run past the last position any blob was found at when only
    // hollow symbols sit there; the grid has at most 12 letters (A-L).
    let max_pos = 47;
    let gene_id = |row: usize, pos: usize| format!("{:02}{}{}", row + 1, (b'A' + (pos / 4) as u8) as char, pos % 4 + 1);
    let mut mutated = std::collections::BTreeSet::new();
    for (r, row) in grid.iter_mut().enumerate() {
        for (p, c) in row.iter_mut().enumerate() {
            if *c == PLACED || *c == UNREAD {
                *c = match classify(centre_x(p), rows[r]) {
                    Some((letter, red)) => {
                        if red {
                            mutated.insert(gene_id(r, p));
                        }
                        letter
                    }
                    None => UNREAD,
                };
            }
        }
        while row.len() <= max_pos {
            match classify(centre_x(row.len()), rows[r]) {
                Some((letter, red)) => {
                    if red {
                        mutated.insert(gene_id(r, row.len()));
                    }
                    row.push(letter)
                }
                None => break,
            }
        }
    }
    let genome = grid.into_iter().map(|r| r.into_iter().collect()).collect();
    // Red blobs too: a mutated symbol found whole as a blob, whatever its cell read.
    for b in symbols.iter().filter(|b| b.5 * 3 >= b.4) {
        mutated.insert(gene_id(nearest(&rows, b.1), index(b.0)));
    }
    let mutated: Vec<String> = mutated.into_iter().collect();
    let columns = positions.iter().map(|&x| index(x)).max().map_or(0, |m| m + 1);
    Some(GeneticsRead { name, name_steps: None, mutated, rows: rows.len(), columns, symbols: symbols.len(), genome })
}

#[cfg(test)]
mod tests {
    use super::*;
    use xcap::image::Rgba;

    fn blob(w: u32, h: u32, x0: u32) -> RgbaImage {
        RgbaImage::from_fn(w, h, |x, y| {
            if x >= x0 && x < x0 + w / 3 && y > h / 4 && y < h * 3 / 4 { Rgba([200, 150, 90, 255]) } else { Rgba([10, 10, 10, 255]) }
        })
    }

    /// The ♀ from a real capture (1 = green), and a ♂ drawn the usual way.
    const FEMALE: [&str; 19] = [
        "...#######...",
        "..#########..",
        ".####....###.",
        ".##.......###",
        "###........##",
        "##.........##",
        "##.........##",
        "###........##",
        "###.......###",
        ".###......##.",
        ".#####..####.",
        "...########..",
        ".....####....",
        ".....###.....",
        "...########..",
        "...########..",
        "...########..",
        ".....###.....",
        ".....###.....",
    ];

    fn male_symbol(size: u32) -> Vec<(u32, u32)> {
        let s = size as f32;
        let (cx, cy, r) = (s * 0.38, s * 0.62, s * 0.3);
        let mut px = Vec::new();
        for y in 0..size {
            for x in 0..size {
                let (fx, fy) = (x as f32 + 0.5, y as f32 + 0.5);
                let d = ((fx - cx).powi(2) + (fy - cy).powi(2)).sqrt();
                let ring = (d - r).abs() < s * 0.07;
                // The shaft from the ring to the top-right corner, and the arrowhead's two sides.
                let shaft = fx > cx + r * 0.6 && fy < cy - r * 0.6 && ((fx - cx) - (cy - fy)).abs() < s * 0.1;
                let head = (fy < s * 0.12 && fx > s * 0.6) || (fx > s * 0.88 && fy < s * 0.4);
                if ring || shaft || head {
                    px.push((x, y));
                }
            }
        }
        px
    }

    fn husbandry_row(symbol: &[(u32, u32)]) -> (RgbaImage, Vec<TextLine>) {
        let mut img = RgbaImage::from_pixel(400, 60, Rgba([33, 28, 27, 255]));
        for &(x, y) in symbol {
            img.put_pixel(130 + x, 15 + y, Rgba([0, 255, 0, 255]));
        }
        // White text after the symbol does not count.
        for x in 160..300 {
            for y in 20..30 {
                if x % 3 == 0 {
                    img.put_pixel(x, y, Rgba([255, 255, 255, 255]));
                }
            }
        }
        let lines = vec![
            TextLine { text: "Husbandry:".into(), x: 10.0, y: 18.0, w: 110.0, h: 16.0, steps: None },
            TextLine { text: "Horse - Pregnant!".into(), x: 160.0, y: 15.0, w: 200.0, h: 16.0, steps: None },
        ];
        (img, lines)
    }

    #[test]
    fn tells_the_gender_symbol_by_its_shape() {
        let female: Vec<(u32, u32)> = FEMALE
            .iter()
            .enumerate()
            .flat_map(|(y, row)| row.chars().enumerate().filter(|(_, c)| *c == '#').map(move |(x, _)| (x as u32, y as u32)))
            .collect();
        let (img, lines) = husbandry_row(&female);
        assert_eq!(panel_gender(&img, &lines), Some("female"));
        let (img, lines) = husbandry_row(&male_symbol(18));
        assert_eq!(panel_gender(&img, &lines), Some("male"));
        let (img, lines) = husbandry_row(&[]);
        assert_eq!(panel_gender(&img, &lines), None);
        let (img, _) = husbandry_row(&female);
        assert_eq!(panel_gender(&img, &[]), None);
    }

    fn step(label: &str) -> Step {
        vec![(label.to_string(), -0.1), ("x".to_string(), -3.0)]
    }

    #[test]
    fn steps_after_cuts_off_the_label() {
        // "Genetics for: Kb" with blanks and repeats, as CTC spells it.
        let labels = ["G", "", "e", "n", "", "for", "", "f", "o", "r", ":", "", " ", "", "K", "K", "", "b", ""];
        let steps: Vec<Step> = labels.iter().map(|l| step(if *l == "for" { "" } else { l })).collect();
        let after = steps_after(&steps, "for").unwrap();
        // From just after the last character before "K" (the space), keeping
        // the blank that leads into it.
        assert_eq!(after.len(), 6);
        assert_eq!(after[1][0].0, "K");
        assert!(steps_after(&steps, "zzz").is_none());
        // A colon wide enough to span several steps, straight into the name.
        let labels = ["f", "o", "r", ":", ":", ":", "R", "", "o"];
        let steps: Vec<Step> = labels.iter().map(|l| step(l)).collect();
        let after = steps_after(&steps, "for").unwrap();
        assert_eq!(after[0][0].0, "R");
    }

    #[test]
    fn the_euro_label_is_not_an_e() {
        let chars: Vec<char> = ALPHABET.chars().collect();
        assert_eq!(chars.iter().filter(|&&c| c == 'E').count(), 1);
        assert_eq!(chars[chars.iter().position(|&c| c == 'A').unwrap() - 1], '€');
    }

    /// Reads every PNG in $STABLE_CAPTURES (whole game frames) and writes
    /// what the app would get to $STABLE_CAPTURES/reads/<name>.json. For
    /// checking name scoring against real captures; run with --ignored.
    #[test]
    #[ignore]
    fn dump_reads_of_saved_captures() {
        let Ok(dir) = std::env::var("STABLE_CAPTURES") else { return };
        let dir = PathBuf::from(dir);
        let out = dir.join("reads");
        std::fs::create_dir_all(&out).unwrap();
        for entry in std::fs::read_dir(&dir).unwrap().flatten() {
            let path = entry.path();
            if path.extension().is_none_or(|e| e != "png") {
                continue;
            }
            let frame = xcap::image::open(&path).unwrap().to_rgba8();
            let started = std::time::Instant::now();
            let read = read_panel(&frame, &out.join("portraits"));
            let ms = started.elapsed().as_millis();
            let stem = path.file_stem().unwrap().to_string_lossy().into_owned();
            match read {
                Ok(panel) => {
                    std::fs::write(out.join(format!("{stem}.json")), serde_json::to_string(&panel).unwrap()).unwrap();
                    println!("{stem}: {} lines, {ms} ms", panel.lines.len());
                }
                Err(e) => println!("{stem}: {e}"),
            }
        }
    }

    #[test]
    fn portraits_of_the_same_view_match_and_others_do_not() {
        let a = blob(300, 180, 60);
        assert_eq!(portrait_difference(&a, &a), 0.0);
        // Shifted a few pixels (crop trimmed differently): still the same view.
        assert!(portrait_difference(&a, &blob(300, 180, 66)) < SAME_PORTRAIT);
        // Animal elsewhere in the frame: a different view.
        assert!(portrait_difference(&a, &blob(300, 180, 180)) >= SAME_PORTRAIT);
        // Crop of another shape: different.
        assert_eq!(portrait_difference(&a, &blob(180, 300, 60)), 255.0);
    }
}
