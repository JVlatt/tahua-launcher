//! Slice selection presets, edited in the launcher and read by the Slice plugins (common/slices/SliceSelection.h
//! in tahua-plugins documents the format): <Documents>/Tahua/Slices/selections.xml.
//! The XML itself is read and written by the UI.

use serde::Serialize;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use crate::targets::documents_dir;

/// An Advanced Output preset saved by Resolume.
#[derive(Debug, Serialize)]
pub struct OutputFile {
    name: String,
    path: PathBuf,
}

fn selections_path(documents: &Path) -> PathBuf {
    documents.join("Tahua").join("Slices").join("selections.xml")
}

/// None when no selection was saved yet.
fn read_from(path: &Path) -> Result<Option<String>, String> {
    match fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Impossible de lire {} : {e}", path.display())),
    }
}

/// Written aside then renamed: the plugins, which watch the file, never see half of it.
fn write_to(path: &Path, xml: &str) -> Result<(), String> {
    let fail = |e: std::io::Error| format!("Impossible d'enregistrer {} : {e}", path.display());
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(fail)?;
    }
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, xml).map_err(fail)?;
    fs::rename(&tmp, path).map_err(fail)
}

fn outputs_in(documents: &Path) -> Vec<OutputFile> {
    let mut outputs = Vec::new();
    for product in ["Resolume Arena", "Resolume Avenue"] {
        let dir = documents.join(product).join("Presets").join("Advanced Output");
        for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.extension().is_some_and(|e| e.eq_ignore_ascii_case("xml")) {
                outputs.push(OutputFile { name: entry.file_name().to_string_lossy().into_owned(), path });
            }
        }
    }
    outputs.sort_by_key(|o| o.name.to_lowercase());
    outputs
}

#[tauri::command]
pub async fn read_selections() -> Result<Option<String>, String> {
    read_from(&selections_path(&documents_dir()?))
}

#[tauri::command]
pub async fn save_selections(xml: String) -> Result<(), String> {
    write_to(&selections_path(&documents_dir()?), &xml)
}

/// The presets in Resolume's own folders; others are picked with a file dialog.
#[tauri::command]
pub async fn list_outputs() -> Result<Vec<OutputFile>, String> {
    Ok(outputs_in(&documents_dir()?))
}

#[tauri::command]
pub async fn read_output(path: PathBuf) -> Result<String, String> {
    if !path.extension().is_some_and(|e| e.eq_ignore_ascii_case("xml")) {
        return Err(format!("{} n'est pas un fichier .xml", path.display()));
    }
    fs::read_to_string(&path).map_err(|e| format!("Impossible de lire {} : {e}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saves_over_the_previous_selections() {
        let docs = tempfile::tempdir().unwrap();
        let path = selections_path(docs.path());
        assert_eq!(read_from(&path).unwrap(), None);
        write_to(&path, "<a/>").unwrap();
        write_to(&path, "<é/>").unwrap();
        assert_eq!(read_from(&path).unwrap().as_deref(), Some("<é/>"));
        assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
    }

    #[test]
    fn lists_only_xml_outputs() {
        let docs = tempfile::tempdir().unwrap();
        let dir = docs.path().join("Resolume Arena").join("Presets").join("Advanced Output");
        fs::create_dir_all(&dir).unwrap();
        for name in ["b.xml", "A.XML", "notes.txt"] {
            fs::write(dir.join(name), "").unwrap();
        }
        let names: Vec<_> = outputs_in(docs.path()).into_iter().map(|o| o.name).collect();
        assert_eq!(names, ["A.XML", "b.xml"]);
    }
}
