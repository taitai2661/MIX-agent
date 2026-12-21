//! Status-specific tray icons drawn at runtime.
//!
//! The repository ships a single full-colour app icon; a system tray needs a
//! small, high-contrast glyph that reads at 16–22 px and changes with the
//! aggregate agent state. Generating the three variants from simple shapes here
//! keeps binary assets and an image-decoding feature out of the build:
//!
//! * `Idle`      — the robot-head silhouette
//! * `Running`   — a play glyph in a circle
//! * `Attention` — a warning triangle (approval / question / budget pending)
//!
//! macOS renders tray images as templates (the system tints them for light and
//! dark menu bars and inverted selection), so on macOS every variant is a black
//! glyph with alpha. Windows and Linux get semantic colour: neutral ink for
//! idle, brand blue for running, amber for attention.

use tauri::image::Image;

/// Logical drawing grid. Each pixel is supersampled 4×4 for clean edges.
const SIZE: u32 = 32;
const SS: u32 = 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayIconState {
    Idle,
    Running,
    Attention,
}

/// RGBA colour for the non-template icon variants.
type Color = [f32; 4];

const INK: Color = [0.16, 0.17, 0.19, 1.0];
const BRAND: Color = [0.23, 0.42, 0.92, 1.0];
const WARNING: Color = [0.82, 0.47, 0.05, 1.0];
const WHITE: Color = [1.0, 1.0, 1.0, 1.0];
const CLEAR: Color = [0.0, 0.0, 0.0, 0.0];

fn circle(x: f32, y: f32, cx: f32, cy: f32, r: f32) -> bool {
    let dx = x - cx;
    let dy = y - cy;
    dx * dx + dy * dy <= r * r
}

fn rounded_rect(x: f32, y: f32, cx: f32, cy: f32, hw: f32, hh: f32, r: f32) -> bool {
    let dx = ((x - cx).abs() - (hw - r)).max(0.0);
    let dy = ((y - cy).abs() - (hh - r)).max(0.0);
    dx * dx + dy * dy <= r * r
}

fn triangle(x: f32, y: f32, a: (f32, f32), b: (f32, f32), c: (f32, f32)) -> bool {
    let sign = |p1: (f32, f32), p2: (f32, f32), p3: (f32, f32)| {
        (p1.0 - p3.0) * (p2.1 - p3.1) - (p2.0 - p3.0) * (p1.1 - p3.1)
    };
    let d1 = sign((x, y), a, b);
    let d2 = sign((x, y), b, c);
    let d3 = sign((x, y), c, a);
    let has_neg = d1 < 0.0 || d2 < 0.0 || d3 < 0.0;
    let has_pos = d1 > 0.0 || d2 > 0.0 || d3 > 0.0;
    !(has_neg && has_pos)
}

/// Robot-head silhouette with two eye cutouts. `scale` lets the glyph sit
/// inside a status ring without touching it.
fn robot_head(x: f32, y: f32, cx: f32, cy: f32, scale: f32, ink: Color) -> Option<Color> {
    let lx = (x - cx) / scale + 16.0;
    let ly = (y - cy) / scale + 16.0;
    let head = rounded_rect(lx, ly, 16.0, 17.5, 10.5, 8.0, 3.2);
    let antenna = rounded_rect(lx, ly, 16.0, 6.0, 1.4, 4.0, 1.0) || circle(lx, ly, 16.0, 3.4, 2.2);
    let ear_l = rounded_rect(lx, ly, 4.0, 18.0, 1.6, 3.4, 1.2);
    let ear_r = rounded_rect(lx, ly, 28.0, 18.0, 1.6, 3.4, 1.2);
    if !(head || antenna || ear_l || ear_r) {
        return None;
    }
    // Eyes are punched out so the glyph stays legible on both templates and
    // colour backgrounds.
    if circle(lx, ly, 12.2, 17.0, 1.9) || circle(lx, ly, 19.8, 17.0, 1.9) {
        return None;
    }
    Some(ink)
}

fn paint(state: TrayIconState, template: bool, x: f32, y: f32) -> Color {
    if template {
        // Menu-bar template images use alpha only; the system supplies the
        // colour. Attention gets a ring around the head so it is distinguishable
        // even without the title count.
        return match state {
            TrayIconState::Idle => robot_head(x, y, 16.0, 16.0, 1.0, INK).unwrap_or(CLEAR),
            TrayIconState::Running => {
                // Ring with a small gap (a subtle "working" spinner cue) plus
                // the robot head in the middle.
                let dx = x - 16.0;
                let dy = y - 16.0;
                let dist = (dx * dx + dy * dy).sqrt();
                let angle = dy.atan2(dx);
                let gap = (angle + std::f32::consts::FRAC_PI_2).abs() < 0.42;
                if (12.4..=14.6).contains(&dist) && !gap {
                    return INK;
                }
                if (dx - 0.0).abs() < 2.0 && dy < -11.0 && dy > -15.0 {
                    return INK;
                }
                robot_head(x, y, 16.0, 16.5, 0.66, INK).unwrap_or(CLEAR)
            }
            TrayIconState::Attention => {
                let outer = triangle(x, y, (16.0, 2.2), (30.2, 28.2), (1.8, 28.2));
                if !outer {
                    return CLEAR;
                }
                let stem = rounded_rect(x, y, 16.0, 14.6, 1.85, 5.0, 1.1);
                let dot = circle(x, y, 16.0, 24.0, 1.9);
                if stem || dot {
                    CLEAR
                } else {
                    INK
                }
            }
        };
    }

    match state {
        TrayIconState::Idle => {
            let base = rounded_rect(x, y, 16.0, 16.0, 14.0, 14.0, 6.0);
            if base {
                robot_head(x, y, 16.0, 16.2, 0.92, WHITE).unwrap_or(WHITE)
            } else {
                CLEAR
            }
        }
        TrayIconState::Running => {
            if !circle(x, y, 16.0, 16.0, 14.5) {
                return CLEAR;
            }
            if triangle(x, y, (13.2, 9.8), (13.2, 22.2), (23.4, 16.0)) {
                WHITE
            } else {
                BRAND
            }
        }
        TrayIconState::Attention => {
            if !triangle(x, y, (16.0, 2.0), (30.6, 28.6), (1.4, 28.6)) {
                return CLEAR;
            }
            let stem = rounded_rect(x, y, 16.0, 14.8, 1.9, 5.0, 1.1);
            let dot = circle(x, y, 16.0, 24.2, 2.0);
            if stem || dot {
                WHITE
            } else {
                WARNING
            }
        }
    }
}

fn render(state: TrayIconState, template: bool) -> Image<'static> {
    let mut rgba = vec![0u8; (SIZE * SIZE * 4) as usize];
    let inv_ss = 1.0 / SS as f32;
    for py in 0..SIZE {
        for px in 0..SIZE {
            let mut r = 0.0f32;
            let mut g = 0.0f32;
            let mut b = 0.0f32;
            let mut a = 0.0f32;
            for sy in 0..SS {
                for sx in 0..SS {
                    let x = px as f32 + (sx as f32 + 0.5) * inv_ss;
                    let y = py as f32 + (sy as f32 + 0.5) * inv_ss;
                    let color = paint(state, template, x, y);
                    r += color[0] * color[3];
                    g += color[1] * color[3];
                    b += color[2] * color[3];
                    a += color[3];
                }
            }
            let samples = (SS * SS) as f32;
            a /= samples;
            if a > 0.0 {
                r /= samples;
                g /= samples;
                b /= samples;
                // Un-premultiply so partially covered edge pixels keep the
                // glyph colour instead of darkening toward transparent black.
                r /= a;
                g /= a;
                b /= a;
            }
            let idx = ((py * SIZE + px) * 4) as usize;
            rgba[idx] = (r.clamp(0.0, 1.0) * 255.0).round() as u8;
            rgba[idx + 1] = (g.clamp(0.0, 1.0) * 255.0).round() as u8;
            rgba[idx + 2] = (b.clamp(0.0, 1.0) * 255.0).round() as u8;
            rgba[idx + 3] = (a.clamp(0.0, 1.0) * 255.0).round() as u8;
        }
    }
    Image::new_owned(rgba, SIZE, SIZE)
}

/// The tray image for the aggregate state. On non-macOS an idle state returns
/// `None` so the caller can keep showing the full-colour application icon.
pub fn status_icon(state: TrayIconState) -> Option<Image<'static>> {
    #[cfg(target_os = "macos")]
    {
        Some(render(state, true))
    }
    #[cfg(not(target_os = "macos"))]
    {
        match state {
            TrayIconState::Idle => None,
            _ => Some(render(state, false)),
        }
    }
}

/// Whether the current platform expects template images.
pub const fn uses_template_icons() -> bool {
    cfg!(target_os = "macos")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_variant_draws_visible_pixels() {
        for state in [
            TrayIconState::Idle,
            TrayIconState::Running,
            TrayIconState::Attention,
        ] {
            for template in [false, true] {
                let image = render(state, template);
                assert_eq!(image.width(), SIZE);
                assert_eq!(image.height(), SIZE);
                let opaque = image
                    .rgba()
                    .chunks_exact(4)
                    .filter(|px| px[3] > 200)
                    .count();
                assert!(
                    opaque > 80,
                    "{state:?} template={template} too empty: {opaque}"
                );
            }
        }
    }

    #[test]
    fn states_produce_distinct_glyphs() {
        let idle = render(TrayIconState::Idle, true).rgba().to_vec();
        let running = render(TrayIconState::Running, true).rgba().to_vec();
        let attention = render(TrayIconState::Attention, true).rgba().to_vec();
        assert_ne!(idle, running);
        assert_ne!(idle, attention);
        assert_ne!(running, attention);
    }

    #[test]
    fn colored_attention_uses_warning_tint() {
        let image = render(TrayIconState::Attention, false);
        let has_amber = image
            .rgba()
            .chunks_exact(4)
            .any(|px| px[3] > 240 && px[0] > 180 && px[2] < 60);
        assert!(has_amber);
    }
}
