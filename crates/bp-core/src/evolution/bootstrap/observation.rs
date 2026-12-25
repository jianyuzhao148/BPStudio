//! Pure-data contract. Only the host can attach an observer, never a candidate.
use serde::{Deserialize, Serialize};
use std::{future::Future, pin::Pin, sync::Arc};

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Html,
    Svg,
    Image,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum Action {
    Click {
        x: u16,
        y: u16,
    },
    Drag {
        x: u16,
        y: u16,
        to_x: u16,
        to_y: u16,
    },
    Key {
        key: String,
        #[serde(default)]
        hold: u16,
    },
    Wait {
        ms: u16,
    },
}
pub const WIDTH: u16 = 960;
pub const HEIGHT: u16 = 600;
impl Action {
    pub fn valid(&self) -> bool {
        let inside = |x: u16, y: u16| x < WIDTH && y < HEIGHT;
        match self {
            Self::Click { x, y } => inside(*x, *y),
            Self::Drag { x, y, to_x, to_y } => inside(*x, *y) && inside(*to_x, *to_y),
            Self::Wait { ms } => (50..=2500).contains(ms),
            Self::Key { key, hold } => {
                *hold <= 1500
                    && (matches!(
                        key.as_str(),
                        "ArrowLeft"
                            | "ArrowRight"
                            | "ArrowDown"
                            | "ArrowUp"
                            | "Enter"
                            | "Space"
                            | "Escape"
                            | "Tab"
                    ) || (key.len() == 1 && key.as_bytes()[0].is_ascii_alphanumeric()))
            }
        }
    }
}
pub struct Request {
    pub format: Format,
    pub content: String,
    pub actions: Vec<Action>,
}
pub struct Frame {
    pub png: Vec<u8>,
    pub thumbnail: String,
    pub changed_pixels: usize,
    pub blank: bool,
}
pub struct Capture {
    pub frames: Vec<Frame>,
    /// Up to four images per case, in chronological row-major order.
    pub sheets: Vec<Vec<u8>>,
    pub errors: Vec<String>,
}

pub type Observer = Arc<
    dyn Fn(Request) -> Pin<Box<dyn Future<Output = Result<Capture, String>> + Send>> + Send + Sync,
>;
