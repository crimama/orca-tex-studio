# TeX Studio (Orca Plugin)

Live LaTeX editing, compilation, PDF preview with SyncTeX, highlights, comments, and copying selected comments with their source context.

## Features

- **Dual UI**:
  - **Custom Editor (`.tex`, `.ltx`)**: Split live TeX editor + PDF preview + comments drawer in an Orca editor tab.
  - **Sidebar Panel (`TeX Studio`)**: Compact right-sidebar view (`PDF`, `Notes`, `Quick TeX`, `Log`) designed to stay open beside Orca's native editor and AI CLI terminals.
- **Real-Time Compilation & SyncTeX**:
  - Auto-detects `lualatex` (`kotex`, `fontspec`) vs `pdflatex` (or `% !TEX program = ...`), runs `bibtex` and follow-up passes automatically.
  - Live shadow preview while typing (without polluting the working tree) plus automatic real compile on save (`editor.save.before`) or external AI edits (`fs.watch`).
  - Bidirectional SyncTeX: `Alt+Click` on PDF jumps to TeX line; `→ PDF` or `Alt+Click` in TeX editor jumps to PDF.
- **PDF Highlighting & Comments (`.texnote` compatible)**:
  - Text selection highlight & comment popover with 5 colors and automatic SyncTeX source linking.
  - Box highlight mode (`▢ Box`) for figures, tables, and equations.
  - Syncs to `.texnote/notes.json` (or `notes-<target>.json`) and `.texnote/notes.md` so AI CLI agents can read all comments directly at any time.
- **Copy selected comments**:
  - Select comments with their checkboxes, or use **Select visible**, then choose **Copy selected**.
  - The clipboard includes the project, source file, line, PDF page, original text, and comment for each selection. Missing source locations are marked unavailable.
