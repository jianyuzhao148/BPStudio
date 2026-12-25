//! Cache only validated image data in the existing previewable artifact area.
//! Neither a model-supplied path nor an API filename grants filesystem access.
use std::io::{self, SeekFrom};
use std::path::PathBuf;
use tokio::fs;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncSeek, AsyncSeekExt, AsyncWriteExt};
use uuid::Uuid;

pub(crate) async fn cache(
    mut input: impl AsyncRead + AsyncSeek + Unpin,
    mime: &str,
) -> io::Result<Option<PathBuf>> {
    let len = input.seek(SeekFrom::End(0)).await?;
    if len < 16 {
        return Ok(None);
    }
    input.rewind().await?;
    let mut header = [0; 16];
    input.read_exact(&mut header).await?;
    input.seek(SeekFrom::End(-12)).await?;
    let mut tail = [0; 12];
    input.read_exact(&mut tail).await?;
    // Detect mismatches and truncated results without decoding pixels.
    let ext = match mime {
        "image/png"
            if len >= 57
                && &header == b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR"
                && &tail == b"\0\0\0\0IEND\xaeB\x60\x82" =>
        {
            "png"
        }
        "image/gif" if matches!(&header[..6], b"GIF87a" | b"GIF89a") && tail[11] == 0x3b => "gif",
        "image/jpeg" | "image/jpg"
            if header.starts_with(b"\xff\xd8\xff") && tail.ends_with(b"\xff\xd9") =>
        {
            "jpg"
        }
        "image/webp"
            if &header[..4] == b"RIFF"
                && &header[8..12] == b"WEBP"
                && matches!(&header[12..], b"VP8 " | b"VP8L" | b"VP8X")
                && u32::from_le_bytes(header[4..8].try_into().unwrap()) as u64 + 8 == len =>
        {
            "webp"
        }
        _ => return Ok(None),
    };
    input.rewind().await?;
    let dir = super::trial_images::TrialImages::active()
        .map_err(|_| io::Error::other("试跑图像授权或输出目录无效"))?
        .and_then(|g| g.outputs)
        .unwrap_or_else(|| std::env::temp_dir().join("bpstudio-artifacts"));
    fs::create_dir_all(&dir).await?;
    let target = dir.join(format!("agent-{}.{ext}", Uuid::new_v4()));
    let mut output = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&target)
        .await?;
    let written = async {
        if tokio::io::copy(&mut input, &mut output).await? != len {
            return Err(io::Error::other("图片大小已变化"));
        }
        output.flush().await
    }
    .await;
    if let Err(e) = written {
        drop(output);
        let _ = fs::remove_file(&target).await;
        return Err(e);
    }
    Ok(Some(target))
}
