import * as crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import { promisify } from 'node:util'
import * as zlib from 'node:zlib'
import type { OrcaWorkerApi } from 'orca/worker'
import type { LiveAgentSession } from './protocol'

export const REMOTE_PDF_CHUNK_SIZE = 49_152 // Keep encoded responses within the terminal buffer

// Self-contained Python 3 helper executed on the remote workspace host (e.g., Linux server)
export const REMOTE_HELPER_PY = String.raw`#!/usr/bin/env python3
import base64
import hashlib
import gzip
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

SKIP_DIRS = {
    ".git", ".hg", ".svn", ".orca", ".texnote", ".venv", "venv",
    "node_modules", "__pycache__", "dist", "build", "results",
    "results_remote", "checkpoints", "wandb", "data", "datasets",
}

def strip_comments(text: str) -> str:
    return "\n".join(re.sub(r"(^|[^\\])%.*", r"\1", ln) for ln in text.splitlines())

def target_stem(target: str) -> str:
    base = os.path.basename(target)
    return re.sub(r"\.(tex|ltx)$", "", base, flags=re.I) or "main"

def assert_inside(root: str, rel: str) -> Path:
    r = Path(root).resolve()
    p = (r / rel).resolve()
    if p != r and r not in p.parents:
        raise ValueError("Path escapes project directory")
    return p

def read_saved_target(project_dir: str):
    try:
        d = json.loads((Path(project_dir) / ".texnote" / "target.json").read_text("utf-8"))
        t = d.get("target")
        return t.strip() if isinstance(t, str) and t.strip() else None
    except Exception:
        return None

def write_saved_target(project_dir: str, target: str):
    d = Path(project_dir) / ".texnote"
    d.mkdir(parents=True, exist_ok=True)
    (d / "target.json").write_text(json.dumps({"target": target}), "utf-8")

def detect_build_scripts(project_dir: str, targets: list):
    scripts = []
    p = Path(project_dir)
    if (p / "build_pdf_ko.sh").is_file():
        ko = next((t for t in targets if re.search(r"ko|kor", t, re.I)), None)
        scripts.append({"label": "build_pdf_ko.sh", "command": "sh build_pdf_ko.sh", "forTarget": ko})
    if (p / "build_pdf.sh").is_file():
        mt = "main.tex" if "main.tex" in targets else (targets[0] if targets else None)
        scripts.append({"label": "build_pdf.sh", "command": "sh build_pdf.sh", "forTarget": mt})
    mk_path = p / "Makefile"
    if mk_path.is_file():
        try:
            mk = mk_path.read_text("utf-8", errors="ignore")
            if re.search(r"^ko\s*:", mk, re.M):
                ko = next((t for t in targets if re.search(r"ko", t, re.I)), None)
                scripts.append({"label": "make ko", "command": "make ko", "forTarget": ko})
            if re.search(r"^kor\s*:", mk, re.M):
                kor = "main.tex" if "main.tex" in targets else None
                scripts.append({"label": "make kor", "command": "make kor", "forTarget": kor})
            if re.search(r"^eng\s*:", mk, re.M):
                eng = next((t for t in targets if re.search(r"eng", t, re.I)), None)
                scripts.append({"label": "make eng", "command": "make eng", "forTarget": eng})
            if re.search(r"^all\s*:", mk, re.M):
                scripts.append({"label": "make all", "command": "make all", "forTarget": None})
        except Exception:
            pass
    return scripts

def select_build_script(scripts: list, target: str):
    if not scripts:
        return None
    for s in scripts:
        if s.get("forTarget") == target:
            return s
    st = target_stem(target).lower()
    if "ko" in st:
        for s in scripts:
            if "ko" in s.get("label", "").lower():
                return s
    if "eng" in st:
        for s in scripts:
            if "eng" in s.get("label", "").lower():
                return s
    for s in scripts:
        if not s.get("forTarget"):
            return s
    return scripts[0]

def collect_project_files(project_dir: str, max_depth: int = 3):
    out = []
    root = Path(project_dir)
    for cur, dirs, files in os.walk(root):
        rel_cur = Path(cur).relative_to(root)
        depth = 0 if str(rel_cur) == "." else len(rel_cur.parts)
        dirs[:] = [d for d in dirs if not d.startswith(".") and d not in SKIP_DIRS]
        if depth >= max_depth:
            dirs[:] = []
        for f in files:
            if f.startswith("."):
                continue
            if re.search(r"\.(tex|ltx|bib|sty|cls)$", f, re.I):
                rel = (rel_cur / f).as_posix() if str(rel_cur) != "." else f
                out.append(rel)
    out.sort()
    return out

def op_discover(req):
    ws_path = req["workspacePath"]
    max_depth = int(req.get("maxDepth", 4))
    root = Path(ws_path)
    if not root.is_dir():
        return {"projects": []}
    by_dir = {}
    for cur, dirs, files in os.walk(root):
        rel_cur = Path(cur).relative_to(root)
        depth = 0 if str(rel_cur) == "." else len(rel_cur.parts)
        dirs[:] = [d for d in dirs if not d.startswith(".") and d not in SKIP_DIRS]
        if depth >= max_depth:
            dirs[:] = []
        for f in files:
            if not re.search(r"\.(tex|ltx)$", f, re.I):
                continue
            full = Path(cur) / f
            try:
                head = full.read_bytes()[:4096].decode("utf-8", errors="ignore")
            except Exception:
                continue
            if re.search(r"^\s*\\documentclass\b", strip_comments(head), re.M):
                by_dir.setdefault(cur, set()).add(f)
    projects = []
    for pdir, tset in by_dir.items():
        targets = sorted(tset, key=lambda x: (0 if x == "main.tex" else 1, x))
        saved = read_saved_target(pdir)
        default_target = saved if saved in targets else targets[0]
        rel_dir = Path(pdir).relative_to(root).as_posix()
        projects.append({
            "projectDir": pdir,
            "relDir": rel_dir,
            "name": root.name if rel_dir == "." else rel_dir,
            "targets": targets,
            "defaultTarget": default_target,
            "files": collect_project_files(pdir),
            "buildScripts": detect_build_scripts(pdir, targets),
        })
    projects.sort(key=lambda x: x["relDir"])
    return {"projects": projects}

BOILERPLATE_RE = re.compile(
    r"^\\(?:documentclass|usepackage|begin\{document\}|end\{document\}|maketitle|bibliographystyle|bibliography|input|include|tableofcontents|appendix|clearpage|newpage|centering|hline|toprule|midrule|bottomrule)\b"
)

def distinctive_lines(text: str):
    out = []
    for ln in text.split("\n"):
        s = ln.strip()
        if len(s) >= 12 and not s.startswith("%") and not BOILERPLATE_RE.match(s):
            out.append(s)
    return out

def match_in_projects(projects: list, text: str, allow_fuzzy: bool = True):
    norm = text.replace("\r\n", "\n")
    t_hash = hashlib.sha256(norm.encode("utf-8")).hexdigest()
    t_trim_hash = hashlib.sha256(norm.rstrip().encode("utf-8")).hexdigest()
    t_lines = set(distinctive_lines(norm))
    best = None
    for proj in projects:
        pdir = proj["projectDir"]
        targets = proj.get("targets", [])
        default_target = proj.get("defaultTarget", "main.tex")
        for rel in proj.get("files", []):
            if not re.search(r"\.(tex|ltx)$", rel, re.I):
                continue
            try:
                content = (Path(pdir) / rel).read_text("utf-8", errors="ignore").replace("\r\n", "\n")
            except Exception:
                continue
            inferred = rel if rel in targets else default_target
            c_hash = hashlib.sha256(content.encode("utf-8")).hexdigest()
            c_trim_hash = hashlib.sha256(content.rstrip().encode("utf-8")).hexdigest()
            if c_hash == t_hash or c_trim_hash == t_trim_hash:
                return {"matched": True, "exact": True, "projectDir": pdir, "relFile": rel, "target": inferred}
            if allow_fuzzy and len(t_lines) >= 2:
                f_lines = distinctive_lines(content)
                if len(f_lines) < 2:
                    continue
                overlap = sum(1 for ln in f_lines if ln in t_lines)
                score = (2.0 * overlap) / (len(f_lines) + len(t_lines))
                if score >= 0.72 and overlap >= 2 and (best is None or score > best["score"]):
                    best = {"projectDir": pdir, "relFile": rel, "target": inferred, "score": score}
    if best:
        return {"matched": True, "exact": False, "projectDir": best["projectDir"], "relFile": best["relFile"], "target": best["target"], "score": best["score"]}
    return {"matched": False}

def op_match_document(req):
    return match_in_projects(req.get("projects", []), req.get("text", ""), bool(req.get("allowFuzzy", True)))

def op_match_across_workspaces(req):
    ws_list = req.get("workspaces", [])
    text = req.get("text", "")
    max_depth = int(req.get("maxDepth", 5))
    discovered_by_ws = []
    # Pass 1: exact match across all workspaces on this remote host
    for ws in ws_list:
        wpath = ws.get("path")
        if not wpath or not os.path.isdir(wpath):
            continue
        projs = op_discover({"workspacePath": wpath, "maxDepth": max_depth}).get("projects", [])
        discovered_by_ws.append((ws, projs))
        hit = match_in_projects(projs, text, allow_fuzzy=False)
        if hit.get("matched"):
            return {
                "matched": True, "exact": True, "workspaceId": ws.get("id"),
                "projectDir": hit["projectDir"], "relFile": hit["relFile"],
                "target": hit["target"], "projects": projs,
            }
    # Pass 2: high-confidence distinctive-line fuzzy match
    best = None
    for ws, projs in discovered_by_ws:
        hit = match_in_projects(projs, text, allow_fuzzy=True)
        if hit.get("matched") and (best is None or hit.get("score", 0) > best["score"]):
            best = {
                "matched": True, "exact": False, "workspaceId": ws.get("id"),
                "projectDir": hit["projectDir"], "relFile": hit["relFile"],
                "target": hit["target"], "projects": projs, "score": hit.get("score", 0),
            }
    if best:
        return best
    return {"matched": False}

def extract_headings(content: str):
    level_map = {"chapter": 0, "section": 1, "subsection": 2, "subsubsection": 3, "paragraph": 4}
    out = []
    for idx, ln in enumerate(content.splitlines(), 1):
        clean = re.sub(r"(^|[^\\])%.*", r"\1", ln)
        m = re.search(r"\\(chapter|section|subsection|subsubsection|paragraph)\*?(?:\[[^\]]*\])?\{([^}]*)\}", clean)
        if m:
            out.append({"level": level_map.get(m.group(1), 1), "title": re.sub(r"\s+", " ", m.group(2)).strip(), "line": idx})
    return out

def extract_includes(content: str):
    refs = []
    for idx, ln in enumerate(content.splitlines(), 1):
        clean = re.sub(r"(^|[^\\])%.*", r"\1", ln)
        for m in re.finditer(r"\\(?:input|include|subfile)\{([^}]+)\}", clean):
            raw = m.group(1).strip()
            if raw and ".." not in raw:
                refs.append((raw, idx, "tex"))
        for m in re.finditer(r"\\(?:bibliography|addbibresource)\{([^}]+)\}", clean):
            for part in m.group(1).split(","):
                raw = part.strip()
                if raw and ".." not in raw:
                    refs.append((raw, idx, "bib"))
    return refs

def op_tree(req):
    pdir = Path(req["projectDir"])
    target = req["target"]
    visited = set()

    def walk(rel_path: str, is_root: bool, ref_kind: str, inc_from, inc_line, depth: int):
        label = os.path.basename(rel_path)
        kind = "root" if is_root else ("bib" if ref_kind == "bib" or rel_path.lower().endswith(".bib") else ("preamble" if "preamble" in label.lower() else "section"))
        if rel_path in visited or depth > 5:
            return {"relPath": rel_path, "label": label, "kind": kind, "exists": True, "includedFrom": inc_from, "includeLine": inc_line, "headings": [], "children": []}
        visited.add(rel_path)
        full = pdir / rel_path
        exists = full.is_file()
        content = full.read_text("utf-8", errors="ignore") if exists else ""
        headings = extract_headings(content) if exists and ref_kind == "tex" else []
        children = []
        if exists and ref_kind == "tex":
            for raw, line_no, rk in extract_includes(content):
                norm = raw.replace("\\", "/")
                cands = ([norm] if norm.lower().endswith(".bib") else [norm + ".bib", norm]) if rk == "bib" else ([norm] if re.search(r"\.(tex|ltx)$", norm, re.I) else [norm + ".tex", norm])
                chosen = cands[0]
                found = False
                for c in cands:
                    if (pdir / c).is_file():
                        chosen = c
                        found = True
                        break
                if rk == "bib" and not found:
                    continue
                children.append(walk(chosen, False, rk, rel_path, line_no, depth + 1))
        return {"relPath": rel_path, "label": label, "kind": kind, "exists": exists, "includedFrom": inc_from, "includeLine": inc_line, "headings": headings, "children": children}

    return {"tree": walk(target, True, "tex", None, None, 0)}

def op_read_file(req):
    p = assert_inside(req["projectDir"], req["relPath"])
    content = p.read_text("utf-8", errors="replace")
    return {"relPath": req["relPath"], "content": content, "mtimeMs": p.stat().st_mtime * 1000.0}

def op_write_file(req):
    p = assert_inside(req["projectDir"], req["relPath"])
    p.write_text(req["content"], "utf-8")
    return {"ok": True, "mtimeMs": p.stat().st_mtime * 1000.0}

def build_path_env(custom_bin: str = ""):
    dirs = []
    seen = set()
    def add(d):
        if d and d.strip() and d.strip() not in seen:
            seen.add(d.strip())
            dirs.append(d.strip())
    if custom_bin:
        add(custom_bin)
    for seg in os.environ.get("PATH", "").split(os.pathsep):
        add(seg)
    for d in ["/usr/local/bin", "/usr/bin", "/bin", "/snap/bin", "/Library/TeX/texbin", "/opt/homebrew/bin"]:
        add(d)
    home = os.environ.get("HOME") or str(Path.home())
    add(os.path.join(home, ".local", "bin"))
    for base in ["/usr/local/texlive", "/opt/texlive", os.path.join(home, "texlive")]:
        if os.path.isdir(base):
            for y in os.listdir(base):
                bdir = os.path.join(base, y, "bin")
                if os.path.isdir(bdir):
                    for arch in os.listdir(bdir):
                        add(os.path.join(bdir, arch))
    env = dict(os.environ)
    env["PATH"] = os.pathsep.join(dirs)
    env["HOME"] = home
    env["max_print_line"] = "10000"
    env.setdefault("TEXMFVAR", "/tmp/texmf-var")
    env.setdefault("TEXMFCACHE", "/tmp/texmf-cache")
    env.setdefault("XDG_CACHE_HOME", "/tmp/cache")
    return env

def detect_engine(tex_source: str, work_dir: str, configured: str) -> str:
    if configured and configured not in ("auto", "script"):
        return configured
    first = "\n".join(tex_source.splitlines()[:20])
    m = re.search(r"^\s*%\s*!TEX\s+(?:TS-)?program\s*=\s*(\w+)", first, re.I | re.M)
    if m and m.group(1).lower() in ("pdflatex", "lualatex", "xelatex", "latexmk"):
        return m.group(1).lower()
    before_doc = tex_source.split(r"\begin{document}")[0]
    extra = []
    for inc in re.finditer(r"\\(?:input|include)\{([^}]+)\}", strip_comments(before_doc)):
        ref = inc.group(1).strip()
        if not ref or ".." in ref:
            continue
        for cand in ([ref] if ref.endswith(".tex") else [ref + ".tex", ref]):
            fp = Path(work_dir) / cand
            if fp.is_file():
                extra.append(fp.read_text("utf-8", errors="ignore")[:16384])
                break
    combined = strip_comments(tex_source + "\n" + "\n".join(extra))
    if re.search(r"\\usepackage(?:\[[^\]]*\])?\{(?:kotex|fontspec|luacode|unicode-math|xeCJK)\}", combined) or re.search(r"\\set(?:main|sans|mono)(?:hangul)?font\b", combined):
        return "lualatex"
    if re.search(r"[\uAC00-\uD7A3]", combined) and not re.search(r"\\usepackage(?:\[[^\]]*\])?\{CJKutf8\}", combined):
        return "lualatex"
    return "pdflatex"

def parse_diagnostics(log_text: str):
    diags = []
    seen = set()
    lines = log_text.splitlines()
    for i, ln in enumerate(lines):
        m = re.match(r"^(?:\./)?([^\s:]+\.(?:tex|ltx|sty|cls|bbl)):(\d+):\s*(.+)$", ln)
        if m:
            k = f"e:{m.group(1)}:{m.group(2)}:{m.group(3).strip()}"
            if k not in seen:
                seen.add(k)
                diags.append({"file": m.group(1), "line": int(m.group(2)), "severity": "error", "message": m.group(3).strip()})
            continue
        if ln.startswith("! "):
            msg = ln[2:].strip()
            lnum = None
            for j in range(i + 1, min(i + 5, len(lines))):
                lm = re.match(r"^l\.(\d+)\b", lines[j])
                if lm:
                    lnum = int(lm.group(1))
                    break
            k = f"e::{lnum}:{msg}"
            if k not in seen:
                seen.add(k)
                diags.append({"file": "", "line": lnum, "severity": "error", "message": msg})
            continue
        wm = re.match(r"^(?:LaTeX|Package\s+\S+)\s+Warning:\s*(.+)$", ln)
        if wm:
            msg = wm.group(1).strip()
            lm = re.search(r"input line (\d+)", msg)
            lnum = int(lm.group(1)) if lm else None
            k = f"w:{lnum}:{msg}"
            if k not in seen:
                seen.add(k)
                diags.append({"file": "", "line": lnum, "severity": "warning", "message": msg})
    return diags[:80]

def prepare_shadow(project_dir: str, rel_path: str, content: str) -> str:
    key = hashlib.sha1(project_dir.encode("utf-8")).hexdigest()[:12]
    shadow = Path(tempfile.gettempdir()) / "orca-tex-studio-shadow" / key
    shadow.mkdir(parents=True, exist_ok=True)
    segs = [s for s in rel_path.replace("\\", "/").split("/") if s]
    top = segs[0]
    for entry in os.listdir(project_dir):
        if entry in (".texnote", ".git", top):
            continue
        src = os.path.join(project_dir, entry)
        dst = shadow / entry
        if dst.is_symlink() and os.readlink(dst) == src:
            continue
        if dst.exists() or dst.is_symlink():
            if dst.is_dir() and not dst.is_symlink():
                shutil.rmtree(dst)
            else:
                dst.unlink()
        os.symlink(src, dst)
    cur_src = Path(project_dir)
    cur_dst = shadow
    for i in range(len(segs) - 1):
        seg = segs[i]
        cur_src = cur_src / seg
        cur_dst = cur_dst / seg
        if cur_dst.is_symlink():
            cur_dst.unlink()
        cur_dst.mkdir(parents=True, exist_ok=True)
        nxt = segs[i + 1]
        for sub in os.listdir(cur_src):
            if sub == nxt:
                continue
            s_src = str(cur_src / sub)
            s_dst = cur_dst / sub
            if s_dst.is_symlink() and os.readlink(s_dst) == s_src:
                continue
            if s_dst.exists() or s_dst.is_symlink():
                if s_dst.is_dir() and not s_dst.is_symlink():
                    shutil.rmtree(s_dst)
                else:
                    s_dst.unlink()
            os.symlink(s_src, s_dst)
    final_p = shadow.joinpath(*segs)
    if final_p.is_symlink():
        final_p.unlink()
    final_p.write_text(content, "utf-8")
    return str(shadow)

def pdf_info(work_dir: str, target: str):
    pdf_p = Path(work_dir) / (target_stem(target) + ".pdf")
    if not pdf_p.is_file():
        return {"exists": False, "pdfPath": str(pdf_p), "size": 0, "mtimeMs": 0, "hash": None}
    raw = pdf_p.read_bytes()
    return {"exists": True, "pdfPath": str(pdf_p), "size": len(raw), "mtimeMs": pdf_p.stat().st_mtime * 1000.0, "hash": hashlib.sha256(raw).hexdigest()}

def op_compile(req):
    t0 = time.time()
    project_dir = req["projectDir"]
    target = req["target"]
    configured = req.get("engine") or "auto"
    custom_bin = req.get("customBinDir") or ""
    overlay = req.get("overlay")
    is_shadow = bool(overlay)
    work_dir = prepare_shadow(project_dir, overlay["relPath"], overlay["content"]) if overlay else project_dir
    env = build_path_env(custom_bin)
    stem = target_stem(target)

    if configured == "script":
        scripts = detect_build_scripts(project_dir, [target])
        chosen = select_build_script(scripts, target)
        if not chosen:
            return {"ok": False, "projectDir": project_dir, "workDir": project_dir, "target": target, "engine": "script", "pdfPath": None, "hasPdf": False, "pdfSize": 0, "pdfMtimeMs": 0, "pdfHash": None, "durationMs": int((time.time() - t0) * 1000), "isShadow": False, "diagnostics": [], "logTail": "", "error": "No Makefile or build_pdf*.sh found."}
        proc = subprocess.run(["sh", "-c", chosen["command"]], cwd=project_dir, env=env, capture_output=True, text=True, timeout=180)
        log = f"$ {chosen['command']}\n{proc.stdout}\n{proc.stderr}"
        info = pdf_info(project_dir, target)
        diags = parse_diagnostics(log)
        ok = proc.returncode == 0 and info["exists"]
        return {"ok": ok, "projectDir": project_dir, "workDir": project_dir, "target": target, "engine": chosen["label"], "pdfPath": info["pdfPath"] if info["exists"] else None, "hasPdf": info["exists"], "pdfSize": info["size"], "pdfMtimeMs": info["mtimeMs"], "pdfHash": info["hash"], "durationMs": int((time.time() - t0) * 1000), "isShadow": False, "diagnostics": diags, "logTail": "\n".join(log.splitlines()[-60:]), "error": None if ok else (next((d["message"] for d in diags if d["severity"] == "error"), None) or f"Script exited with code {proc.returncode}")}

    tex_path = Path(work_dir) / target
    if not tex_path.is_file():
        return {"ok": False, "projectDir": project_dir, "workDir": work_dir, "target": target, "engine": configured, "pdfPath": None, "hasPdf": False, "pdfSize": 0, "pdfMtimeMs": 0, "pdfHash": None, "durationMs": int((time.time() - t0) * 1000), "isShadow": is_shadow, "diagnostics": [], "logTail": "", "error": f"Cannot read {target}"}
    tex_source = tex_path.read_text("utf-8", errors="ignore")
    engine = detect_engine(tex_source, work_dir, configured)

    def run_cmd(cmd_args):
        exe = shutil.which(cmd_args[0], path=env["PATH"])
        if not exe:
            return 127, "", f"Cannot find '{cmd_args[0]}' on remote host ({sys.platform}). PATH={env['PATH']}"
        p = subprocess.run([exe] + cmd_args[1:], cwd=work_dir, env=env, capture_output=True, text=True, timeout=150)
        return p.returncode, p.stdout, p.stderr

    combined = ""
    if engine == "latexmk":
        code, out, err = run_cmd(["latexmk", "-pdf", "-synctex=1", "-interaction=nonstopmode", "-file-line-error", target])
        combined = out + "\n" + err
    else:
        args = [engine, "-synctex=1", "-interaction=nonstopmode", "-file-line-error", target]
        code, out, err = run_cmd(args)
        combined += out + "\n" + err
        if code != 127:
            aux_p = Path(work_dir) / (stem + ".aux")
            bbl_p = Path(work_dir) / (stem + ".bbl")
            aux = aux_p.read_text("utf-8", errors="ignore") if aux_p.is_file() else ""
            has_bib = bool(re.search(r"\\bibdata\{", aux) and re.search(r"\\citation\{", aux))
            need_rerun = bool(re.search(r"Rerun to get cross-references right|Label\(s\) may have changed|Citation .* undefined", out, re.I))
            if has_bib and (not bbl_p.is_file() or re.search(r"Citation .* undefined", out, re.I)):
                _, bo, be = run_cmd(["bibtex", stem])
                combined += "\n--- bibtex ---\n" + bo + "\n" + be
                need_rerun = True
            if need_rerun:
                code, out2, err2 = run_cmd(args)
                combined += "\n--- pass 2 ---\n" + out2 + "\n" + err2
                if re.search(r"Rerun to get cross-references right|Label\(s\) may have changed", out2, re.I):
                    code, out3, err3 = run_cmd(args)
                    combined += "\n--- pass 3 ---\n" + out3 + "\n" + err3

    info = pdf_info(work_dir, target)
    diags = parse_diagnostics(combined)
    ok = code == 0 and info["exists"]
    if ok and not is_shadow and info["hash"]:
        try:
            td = Path(project_dir) / ".texnote"
            td.mkdir(parents=True, exist_ok=True)
            bp = td / "build.json"
            bd = json.loads(bp.read_text("utf-8")) if bp.is_file() else {}
            tmap = bd.get("targets") if isinstance(bd.get("targets"), dict) else {}
            tmap[target] = {"revision": info["hash"], "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
            bd["targets"] = tmap
            bp.write_text(json.dumps(bd), "utf-8")
        except Exception:
            pass
    return {
        "ok": ok, "projectDir": project_dir, "workDir": work_dir, "target": target,
        "engine": engine, "pdfPath": info["pdfPath"] if info["exists"] else None,
        "hasPdf": info["exists"], "pdfSize": info["size"], "pdfMtimeMs": info["mtimeMs"],
        "pdfHash": info["hash"], "durationMs": int((time.time() - t0) * 1000),
        "isShadow": is_shadow, "diagnostics": diags,
        "logTail": "\n".join(combined.splitlines()[-60:]),
        "error": None if ok else (next((d["message"] for d in diags if d["severity"] == "error"), None) or f"{engine} exited with code {code}"),
    }

def op_pdf_meta(req):
    work_dir = req.get("workDir") or req["projectDir"]
    project_dir = req["projectDir"]
    target = req["target"]
    chunk_size = int(req.get("chunkSize", 49152))
    info = pdf_info(work_dir, target)
    is_shadow = work_dir != project_dir
    if not info["exists"] and is_shadow:
        info = pdf_info(project_dir, target)
        is_shadow = False
    total_chunks = (info["size"] + chunk_size - 1) // chunk_size if info["exists"] else 0
    return {
        "exists": info["exists"], "projectDir": project_dir, "target": target,
        "pdfPath": info["pdfPath"] if info["exists"] else None, "size": info["size"],
        "mtimeMs": info["mtimeMs"], "hash": info["hash"], "chunkSize": chunk_size,
        "totalChunks": total_chunks, "isShadow": is_shadow,
    }

def op_pdf_chunk(req):
    work_dir = req.get("workDir") or req["projectDir"]
    project_dir = req["projectDir"]
    target = req["target"]
    idx = max(0, int(req.get("index", 0)))
    chunk_size = max(8192, min(262144, int(req.get("chunkSize", 131072))))
    pdf_p = Path(work_dir) / (target_stem(target) + ".pdf")
    if not pdf_p.is_file():
        pdf_p = Path(project_dir) / (target_stem(target) + ".pdf")
    with open(pdf_p, "rb") as f:
        f.seek(idx * chunk_size)
        data = f.read(chunk_size)
    return {"index": idx, "dataBase64": base64.b64encode(data).decode("ascii"), "byteLength": len(data)}

def op_synctex_edit(req):
    work_dir = req.get("workDir") or req["projectDir"]
    project_dir = req["projectDir"]
    target = req["target"]
    env = build_path_env(req.get("customBinDir") or "")
    exe = shutil.which("synctex", path=env["PATH"])
    if not exe:
        return {"found": False, "path": None, "relPath": None, "line": None, "column": None}
    pdf_p = str(Path(work_dir) / (target_stem(target) + ".pdf"))
    p = subprocess.run([exe, "edit", "-o", f"{int(req['page'])}:{float(req['xPt']):.2f}:{float(req['yPt']):.2f}:{pdf_p}"], cwd=work_dir, env=env, capture_output=True, text=True, timeout=5)
    im = re.search(r"^Input:(.+)$", p.stdout, re.M)
    lm = re.search(r"^Line:(\d+)$", p.stdout, re.M)
    cm = re.search(r"^Column:(-?\d+)$", p.stdout, re.M)
    if not im or not lm:
        return {"found": False, "path": None, "relPath": None, "line": None, "column": None}
    resolved = im.group(1).strip()
    if work_dir != project_dir and resolved.startswith(work_dir):
        resolved = os.path.join(project_dir, os.path.relpath(resolved, work_dir))
    rel = os.path.relpath(resolved, project_dir).replace("\\", "/")
    if rel.startswith(".."):
        rel = os.path.basename(resolved)
    return {"found": True, "path": resolved, "relPath": rel, "line": max(1, int(lm.group(1))), "column": int(cm.group(1)) if cm else None}

def op_synctex_view(req):
    work_dir = req.get("workDir") or req["projectDir"]
    target = req["target"]
    env = build_path_env(req.get("customBinDir") or "")
    exe = shutil.which("synctex", path=env["PATH"])
    if not exe:
        return {"found": False, "page": None, "x": None, "y": None, "w": None, "h": None}
    pdf_p = str(Path(work_dir) / (target_stem(target) + ".pdf"))
    tex_p = str(Path(work_dir) / req["relFile"])
    p = subprocess.run([exe, "view", "-i", f"{int(req['line'])}:{int(req.get('column', 1))}:{tex_p}", "-o", pdf_p], cwd=work_dir, env=env, capture_output=True, text=True, timeout=5)
    pm = re.search(r"^Page:(\d+)$", p.stdout, re.M)
    if not pm:
        return {"found": False, "page": None, "x": None, "y": None, "w": None, "h": None}
    def fval(pat):
        m = re.search(pat, p.stdout, re.M)
        return float(m.group(1)) if m else None
    return {"found": True, "page": int(pm.group(1)), "x": fval(r"^h:([\d.-]+)$"), "y": fval(r"^v:([\d.-]+)$"), "w": fval(r"^W:([\d.-]+)$"), "h": fval(r"^H:([\d.-]+)$")}

def op_notes_read(req):
    pdir = Path(req["projectDir"])
    stem = target_stem(req["target"])
    jname = "notes.json" if stem == "main" else f"notes-{stem}.json"
    mname = "notes.md" if stem == "main" else f"notes-{stem}.md"
    jp = pdir / ".texnote" / jname
    notes = []
    if jp.is_file():
        d = json.loads(jp.read_text("utf-8"))
        if not isinstance(d, list):
            raise ValueError(f"Invalid notes file: {jp}")
        notes = d
    return {"notes": notes, "relMdPath": f".texnote/{mname}", "mdPath": str(pdir / ".texnote" / mname)}

def op_notes_chunk(req):
    result = op_notes_read(req)
    raw = json.dumps(result, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    digest = hashlib.sha256(raw).hexdigest()
    if req.get("digest") and req["digest"] != digest:
        raise ValueError("Notes changed while reading; please retry")
    payload = gzip.compress(raw)
    offset = int(req.get("offset", 0))
    chunk = payload[offset:offset + 49152]
    return {"data": base64.b64encode(chunk).decode("ascii"), "digest": digest, "total": len(payload), "gzip": True}

def render_notes_md(target: str, notes: list) -> str:
    pdf_name = f"{target_stem(target)}.pdf"
    lines = [f"# PDF memos on {pdf_name}", ""]
    if not notes:
        return "\n".join(lines)
    for idx, note in enumerate(notes, 1):
        meta = [f"page {note.get('page', 1)}", note.get("status", "open")]
        color = note.get("color")
        if color and color != "yellow":
            meta.append(str(color))
        lines.append(f"## Memo {idx} ({', '.join(meta)})")
        src = note.get("source")
        if isinstance(src, dict) and src.get("path"):
            line = src.get("line", 1)
            end_line = src.get("endLine")
            line_spec = f"{line}-{end_line}" if end_line and end_line != line else f"{line}"
            lines.append(f"Source: {src['path']}:{line_spec}")
        quote = (note.get("quote") or "").strip()
        if quote:
            for ql in quote.splitlines():
                lines.append(f"> {ql}")
            lines.append("")
        comment = (note.get("comment") or "").strip()
        if comment:
            lines.append(comment)
            lines.append("")
        else:
            lines.append("(Highlight only — no comment text)")
            lines.append("")
    return "\n".join(lines)

def write_notes_atomic(project_dir: str, target: str, notes: list):
    pdir = Path(project_dir)
    stem = target_stem(target)
    jname = "notes.json" if stem == "main" else f"notes-{stem}.json"
    mname = "notes.md" if stem == "main" else f"notes-{stem}.md"
    td = pdir / ".texnote"
    td.mkdir(parents=True, exist_ok=True)
    jp = td / jname
    mp = td / mname
    pid = os.getpid()
    tmp_j = td / f"{jname}.tmp-{pid}"
    tmp_m = td / f"{mname}.tmp-{pid}"
    tmp_j.write_text(json.dumps(notes, ensure_ascii=False, indent=2) + "\n", "utf-8")
    tmp_j.replace(jp)
    tmp_m.write_text(render_notes_md(target, notes), "utf-8")
    tmp_m.replace(mp)
    return {"relMdPath": f".texnote/{mname}", "mdPath": str(mp)}

def op_notes_write(req):
    pdir = Path(req["projectDir"])
    stem = target_stem(req["target"])
    jname = "notes.json" if stem == "main" else f"notes-{stem}.json"
    mname = "notes.md" if stem == "main" else f"notes-{stem}.md"
    td = pdir / ".texnote"
    td.mkdir(parents=True, exist_ok=True)
    (td / jname).write_text(req["jsonContent"], "utf-8")
    (td / mname).write_text(req["mdContent"], "utf-8")
    return {"ok": True, "relMdPath": f".texnote/{mname}", "mdPath": str(td / mname)}

def op_notes_add(req):
    cur = op_notes_read(req)
    notes = list(cur["notes"])
    note = req["note"]
    if not any(n.get("id") == note.get("id") for n in notes):
        notes.append(note)
    written = write_notes_atomic(req["projectDir"], req["target"], notes)
    return {"note": note, "count": len(notes), **written}

def op_notes_update(req):
    cur = op_notes_read(req)
    notes = list(cur["notes"])
    target_id = req["id"]
    patch = req.get("patch") or {}
    updated = None
    next_notes = []
    for n in notes:
        if n.get("id") == target_id:
            merged = dict(n)
            merged.update(patch)
            updated = merged
            next_notes.append(merged)
        else:
            next_notes.append(n)
    written = write_notes_atomic(req["projectDir"], req["target"], next_notes)
    return {"note": updated, "count": len(next_notes), **written}

def op_notes_delete(req):
    cur = op_notes_read(req)
    target_id = req["id"]
    next_notes = [n for n in cur["notes"] if n.get("id") != target_id]
    written = write_notes_atomic(req["projectDir"], req["target"], next_notes)
    return {"deleted": True, "count": len(next_notes), **written}

def op_notes_append_sent(req):
    cur = op_notes_read(req)
    id_set = set(req.get("noteIds") or [])
    rec = req["record"]
    next_notes = []
    for n in cur["notes"]:
        if n.get("id") in id_set:
            merged = dict(n)
            prev = merged.get("sentTo")
            merged["sentTo"] = (list(prev) if isinstance(prev, list) else []) + [rec]
            merged["updatedAt"] = rec.get("at")
            next_notes.append(merged)
        else:
            next_notes.append(n)
    written = write_notes_atomic(req["projectDir"], req["target"], next_notes)
    return {"count": len(next_notes), **written}

def op_write_target(req):
    write_saved_target(req["projectDir"], req["target"])
    return {"ok": True}

def op_pwd(_req):
    return {"path": os.getcwd()}

OPS = {
    "pwd": op_pwd,
    "discover": op_discover,
    "matchDocument": op_match_document,
    "matchAcrossWorkspaces": op_match_across_workspaces,
    "tree": op_tree,
    "readFile": op_read_file,
    "writeFile": op_write_file,
    "compile": op_compile,
    "pdfMeta": op_pdf_meta,
    "pdfChunk": op_pdf_chunk,
    "synctexEdit": op_synctex_edit,
    "synctexView": op_synctex_view,
    "notesRead": op_notes_read,
    "notesChunk": op_notes_chunk,
    "notesWrite": op_notes_write,
    "notesAdd": op_notes_add,
    "notesUpdate": op_notes_update,
    "notesDelete": op_notes_delete,
    "notesAppendSent": op_notes_append_sent,
    "writeTarget": op_write_target,
}

def main():
    req_id = sys.argv[1] if len(sys.argv) > 1 else "0"
    raw_in = sys.stdin.read()
    clean_b64 = re.sub(r"\s+", "", raw_in)
    try:
        raw_req = base64.b64decode(clean_b64)
        if raw_req.startswith(bytes([31, 139])):
            raw_req = gzip.decompress(raw_req)
        req = json.loads(raw_req.decode("utf-8"))
        fn = OPS.get(req.get("op"))
        if not fn:
            resp = {"ok": False, "error": f"Unknown op: {req.get('op')}"}
        else:
            resp = {"ok": True, "result": fn(req)}
    except Exception as e:
        resp = {"ok": False, "error": str(e)}
    out_b64 = base64.b64encode(json.dumps(resp, ensure_ascii=False).encode("utf-8")).decode("ascii")
    sys.stdout.write(f"\n<<<TS_B_{req_id}>>>\n")
    for i in range(0, len(out_b64), 64):
        sys.stdout.write(out_b64[i:i+64] + "\n")
    sys.stdout.write(f"<<<TS_E_{req_id}>>>\n")
    sys.stdout.flush()

if __name__ == "__main__":
    main()
`

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g

function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, '')
}

function wrapLines(str: string, width = 72): string {
  const chunks: string[] = []
  for (let i = 0; i < str.length; i += width) {
    chunks.push(str.slice(i, i + width))
  }
  return chunks.join('\n')
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

type CliResult = { ok: boolean; result?: any; error?: { code?: string; message?: string } }
type CliRunner = (args: string[]) => Promise<CliResult>

export function orcaCliCandidates(platform: string, configuredCommand?: string): string[] {
  const candidates = platform === 'darwin'
    ? [configuredCommand, 'orca', '/opt/homebrew/bin/orca', '/usr/local/bin/orca']
    : [configuredCommand, 'orca-ide']
  return candidates.filter((value): value is string => Boolean(value))
}

async function runOrcaCli(args: string[]): Promise<CliResult> {
  const candidates = orcaCliCandidates(process.platform, process.env.ORCA_CLI_COMMAND)
  for (const executable of candidates) {
    if (executable.includes('/') && !fs.existsSync(executable)) continue
    try {
      const { stdout } = await promisify(execFile)(executable, [...args, '--json'], {
        timeout: 30_000, maxBuffer: 8 * 1024 * 1024
      })
      return JSON.parse(stdout) as CliResult
    } catch (error) {
      const failure = error as Error & { code?: string; stdout?: string }
      if (failure.code === 'ENOENT') continue
      if (failure.stdout) {
        try { return JSON.parse(failure.stdout) as CliResult } catch { /* report original error */ }
      }
      throw new Error('Orca CLI failed: ' + failure.message)
    }
  }
  throw new Error('Orca CLI was not found in the plugin worker environment')
}

export async function findRemoteEnvironment(workspaceId: string, run: CliRunner = runOrcaCli): Promise<string> {
  const listing = await run(['environment', 'list'])
  if (!listing.ok || !Array.isArray(listing.result?.environments)) {
    throw new Error(listing.error?.message || 'Could not list Orca environments')
  }
  const matches = new Map<string, string>()
  for (const environment of listing.result.environments) {
    const result = await run(['worktree', 'show', '--environment', environment.id, '--worktree', 'id:' + workspaceId])
    if (!result.ok) {
      if (result.error?.code === 'selector_not_found') continue
      throw new Error('Could not inspect Orca environment ' + (environment.name || environment.id) + ': ' + (result.error?.message || 'unknown error'))
    }
    if (result.result?.worktree?.id === workspaceId) {
      matches.set(environment.runtimeId || environment.id, environment.id)
    }
  }
  if (matches.size !== 1) {
    throw new Error(matches.size ? 'Workspace exists in multiple Orca environments' : 'Workspace was not found in any paired Orca environment')
  }
  return [...matches.values()][0]
}

export class RemoteWorkspaceBridge {
  private readonly orca: OrcaWorkerApi
  private readonly helperPath = '/tmp/orca-tex-studio-helper-' + crypto.randomBytes(12).toString('hex') + '.py'
  private readonly helperB64Path = this.helperPath + '.gz.b64'
  private terminalByWorkspace = new Map<string, string>()
  private envByWorkspace = new Map<string, string>()
  private lastVerifiedAtByTerminal = new Map<string, number>()
  private lastCursorByTerminal = new Map<string, number | string>()
  private queue: Promise<unknown> = Promise.resolve()
  private cliTerminals = new Map<string, string>()
  private readonly runCli: CliRunner

  constructor(orca: OrcaWorkerApi, runCli: CliRunner = runOrcaCli) {
    this.orca = orca
    this.runCli = runCli
  }

  async resolveEnvironment(workspaceId: string): Promise<string> {
    const cached = this.envByWorkspace.get(workspaceId)
    if (cached) return cached
    const env = await findRemoteEnvironment(workspaceId, this.runCli)
    this.envByWorkspace.set(workspaceId, env)
    return env
  }

  async listRemoteAgentsAndTerminals(workspaceId: string): Promise<LiveAgentSession[]> {
    const environment = await this.resolveEnvironment(workspaceId)
    const [termRes, agentRes] = await Promise.all([
      this.runCli(['terminal', 'list', '--environment', environment, '--worktree', 'id:' + workspaceId]),
      this.runCli(['agent', 'list', '--environment', environment, '--worktree', 'id:' + workspaceId]).catch(
        (): CliResult => ({ ok: false })
      )
    ])

    const terminals = Array.isArray(termRes.result?.terminals) ? termRes.result.terminals : []
    const agents = agentRes.ok && Array.isArray(agentRes.result?.agents) ? agentRes.result.agents : []

    const agentByPane = new Map<string, any>()
    for (const a of agents) {
      if (a?.paneKey) agentByPane.set(String(a.paneKey), a)
    }

    const sessions: LiveAgentSession[] = []
    for (const t of terminals) {
      const handle = t?.handle
      if (!handle || t.connected === false || t.writable === false) continue
      if (t.title === 'TeX Studio Remote Helper') continue
      const paneKey = t.tabId && t.leafId ? `${t.tabId}:${t.leafId}` : ''
      const ag = paneKey ? agentByPane.get(paneKey) : undefined
      const agentKind = (ag?.agent || t.agentIdentity || null) as string | null
      const isAgent = Boolean(ag || t.agentIdentity)
      const rawState = ag?.state
      const state: LiveAgentSession['state'] =
        rawState === 'working' || rawState === 'blocked' || rawState === 'waiting' || rawState === 'done'
          ? rawState
          : isAgent
            ? 'waiting'
            : 'terminal'
      sessions.push({
        terminalId: String(handle),
        title: String(ag?.title || t.title || agentKind || `Terminal ${String(handle).slice(0, 8)}`),
        agent: agentKind,
        state,
        stateStartedAt: Number(ag?.updatedAt || t.lastOutputAt || 0),
        sessionId: ag?.orcaSessionId ? String(ag.orcaSessionId) : null,
        isAgent
      })
    }

    // Put recognized AI agents (codex, antigravity, claude, ...) ahead of plain shells
    sessions.sort((a, b) => Number(b.isAgent) - Number(a.isAgent))
    return sessions
  }

  async sendToRemoteTerminal(
    workspaceId: string,
    terminalId: string,
    text: string,
    enter: boolean
  ): Promise<{ accepted: boolean }> {
    const environment = await this.resolveEnvironment(workspaceId)
    const args = [
      'terminal',
      'send',
      '--environment',
      environment,
      '--terminal',
      terminalId,
      '--text',
      text
    ]
    if (enter) args.push('--enter')
    const res = await this.runCli(args)
    if (!res.ok) {
      throw new Error(res.error?.message || `Failed to send text to remote terminal ${terminalId}`)
    }
    return { accepted: true }
  }

  async launchRemoteAgent(
    workspaceId: string,
    agent: string,
    prompt: string
  ): Promise<{ terminalId: string }> {
    const environment = await this.resolveEnvironment(workspaceId)
    const res = await this.runCli([
      'agent',
      'launch',
      '--environment',
      environment,
      '--worktree',
      'id:' + workspaceId,
      '--agent',
      agent,
      '--prompt',
      prompt,
      '--surface',
      'terminal'
    ])
    if (!res.ok) {
      throw new Error(res.error?.message || `Failed to launch remote agent ${agent}`)
    }
    const handle =
      res.result?.terminal?.handle ||
      res.result?.terminalId ||
      res.result?.orcaSessionId ||
      ''
    return { terminalId: String(handle) }
  }

  private async terminalCall(method: 'terminal.read' | 'terminal.sendText' | 'terminal.close', params: any): Promise<any> {
    const environment = this.cliTerminals.get(params.terminalId)
    if (!environment) {
      const { cursor: _cursor, ...hostParams } = params
      return this.orca.host.call(method, hostParams)
    }
    const args = ['terminal', method === 'terminal.sendText' ? 'send' : method.slice('terminal.'.length),
      '--environment', environment, '--terminal', params.terminalId]
    if (method === 'terminal.read') {
      if (params.cursor != null) args.push('--cursor', String(params.cursor))
      args.push('--limit', '2000')
    }
    if (method === 'terminal.sendText') {
      args.push('--text', params.text)
      if (params.enter) args.push('--enter')
    }
    let result = await this.runCli(args)
    if (method === 'terminal.sendText' && !result.ok) {
      const message = result.error?.message || ''
      const requestId = /Terminal prompt request ID:\s*([a-f0-9-]+)/i.exec(message)?.[1]
      if (requestId && (result.error?.code === 'terminal_not_writable' || /terminal_not_writable/i.test(message))) {
        for (let attempt = 0; attempt < 3 && !result.ok; attempt++) {
          result = await this.runCli([...args, '--retry-request', requestId, '--wait-submit', '5'])
          if (!result.ok && result.error?.code !== 'terminal_not_writable' &&
              !/terminal_not_writable/i.test(result.error?.message || '')) break
        }
        if (!result.ok && !result.error?.message?.includes(requestId)) {
          result.error = { ...result.error, message: (result.error?.message || message) + ' (request ID: ' + requestId + ')' }
        }
      }
    }
    if (!result.ok) {
      throw new Error('Orca CLI ' + method + ' (' + params.terminalId + '): ' + (result.error?.message || 'failed'))
    }
    if (method === 'terminal.sendText' && result.result?.send?.accepted === false) {
      throw new Error('Orca CLI terminal.sendText (' + params.terminalId + '): input was not accepted')
    }
    if (method === 'terminal.read') {
      const terminal = result.result?.terminal
      return { lines: terminal?.tail || [], status: terminal?.status, nextCursor: terminal?.nextCursor, latestCursor: terminal?.latestCursor, truncated: terminal?.truncated }
    }
    return result.result
  }

  private async ensureTerminal(workspaceId: string, forceVerify = false): Promise<string> {
    const existing = this.terminalByWorkspace.get(workspaceId)
    if (existing) {
      const lastOk = this.lastVerifiedAtByTerminal.get(existing) || 0
      if (!forceVerify && Date.now() - lastOk < 30_000) {
        return existing
      }
      try {
        const state = await this.terminalCall('terminal.read', { terminalId: existing, maxLines: 5 })
        if (state.status === 'exited') throw new Error('Remote helper terminal has exited')
        this.lastVerifiedAtByTerminal.set(existing, Date.now())
        if (state.latestCursor != null) this.lastCursorByTerminal.set(existing, state.latestCursor)
        else if (state.nextCursor != null) this.lastCursorByTerminal.set(existing, state.nextCursor)
        return existing
      } catch {
        this.terminalByWorkspace.delete(workspaceId)
        this.lastVerifiedAtByTerminal.delete(existing)
        this.lastCursorByTerminal.delete(existing)
      }
    }

    let terminalId: string
    try {
      const created = await this.orca.host.call('terminal.create', {
        workspaceId,
        title: 'TeX Studio Remote Helper'
      })
      terminalId = created.terminalId
    } catch (error) {
      if (!String(error).includes('no workspace has this id')) throw error
      const environment = await this.resolveEnvironment(workspaceId)
      const created = await this.runCli(['terminal', 'create', '--environment', environment,
        '--worktree', 'id:' + workspaceId, '--title', 'TeX Studio Remote Helper'])
      if (!created.ok || !created.result?.terminal?.handle) {
        throw new Error(created.error?.message || 'Could not create paired workspace terminal')
      }
      terminalId = created.result.terminal.handle
      this.cliTerminals.set(terminalId, environment)
    }
    this.terminalByWorkspace.set(workspaceId, terminalId)

    // 1. Wait until the remote shell is actually ready to run commands.
    // Use printf with split arguments so the echoed command line never matches the output token.
    const shellTok = crypto.randomBytes(4).toString('hex')
    const shellReadyOut = `TS_SHELL_${shellTok}_UP`
    const shellDeadline = Date.now() + 20_000
    let shellReady = false
    let lastProbe = 0
    while (Date.now() < shellDeadline) {
      if (Date.now() - lastProbe >= 650) {
        lastProbe = Date.now()
        await this.terminalCall('terminal.sendText', {
          terminalId,
          text: `printf 'TS_SHELL_%s_UP\\n' '${shellTok}'`,
          enter: true
        })
      }
      await sleep(140)
      const read = await this.terminalCall('terminal.read', { terminalId, maxLines: 60 })
      const joined = stripAnsi((read.lines || []).join('\n'))
      if (joined.includes(shellReadyOut)) {
        shellReady = true
        break
      }
    }
    if (!shellReady) {
      throw new Error('Timed out waiting for remote workspace shell to become ready')
    }

    // 2. Upload gzip-compressed helper in ~3.2 KB chunks (strictly <= 4096 chars for Orca terminal.sendText)
    const gzB64 = zlib.gzipSync(Buffer.from(REMOTE_HELPER_PY, 'utf8')).toString('base64')
    const chunkChars = 3200
    await this.terminalCall('terminal.sendText', {
      terminalId,
      text: `rm -f ${this.helperB64Path} ${this.helperPath}`,
      enter: true
    })
    await sleep(45)

    for (let offset = 0; offset < gzB64.length; offset += chunkChars) {
      const part = wrapLines(gzB64.slice(offset, offset + chunkChars), 72)
      const stepTok = crypto.randomBytes(3).toString('hex')
      const stepOut = `TS_UP_${stepTok}_OK`
      const cmd = [
        `cat <<'__TS_P__' >> ${this.helperB64Path}`,
        part,
        `__TS_P__`,
        `printf 'TS_UP_%s_OK\\n' '${stepTok}'`
      ].join('\n')
      await this.terminalCall('terminal.sendText', {
        terminalId,
        text: cmd,
        enter: true
      })
      const stepDeadline = Date.now() + 10_000
      let stepOk = false
      while (Date.now() < stepDeadline) {
        await sleep(70)
        const read = await this.terminalCall('terminal.read', { terminalId, maxLines: 60 })
        const joined = stripAnsi((read.lines || []).join('\n'))
        if (joined.includes(stepOut)) {
          stepOk = true
          break
        }
      }
      if (!stepOk) {
        throw new Error('Timed out uploading TeX Studio remote helper chunk')
      }
    }

    // 3. Decompress helper with python3 and verify ready
    const bootTok = crypto.randomBytes(4).toString('hex')
    const bootOut = `TS_BOOT_${bootTok}_OK`
    const decodeCmd = [
      `python3 -c "import base64,gzip,pathlib; pathlib.Path('${this.helperPath}').write_bytes(gzip.decompress(base64.b64decode(''.join(pathlib.Path('${this.helperB64Path}').read_text().split()))))" && rm -f ${this.helperB64Path} && printf 'TS_BOOT_%s_OK\\n' '${bootTok}'`
    ].join('\n')

    await this.terminalCall('terminal.sendText', {
      terminalId,
      text: decodeCmd,
      enter: true
    })

    const deadline = Date.now() + 15_000
    while (Date.now() < deadline) {
      await sleep(100)
      const read = await this.terminalCall('terminal.read', { terminalId, maxLines: 60 })
      const joined = stripAnsi((read.lines || []).join('\n'))
      if (joined.includes(bootOut)) {
        this.lastVerifiedAtByTerminal.set(terminalId, Date.now())
        if (read.latestCursor != null) this.lastCursorByTerminal.set(terminalId, read.latestCursor)
        else if (read.nextCursor != null) this.lastCursorByTerminal.set(terminalId, read.nextCursor)
        return terminalId
      }
    }
    throw new Error('Timed out decompressing TeX Studio remote helper (is python3 available on remote host?)')
  }

  private async runOnce<T>(
    workspaceId: string,
    op: string,
    payload: Record<string, unknown>,
    timeoutMs: number,
    forceVerify: boolean
  ): Promise<T> {
    const terminalId = await this.ensureTerminal(workspaceId, forceVerify)
    const reqId = crypto.randomBytes(5).toString('hex')
    const startMarker = `<<<TS_B_${reqId}>>>`
    const endMarker = `<<<TS_E_${reqId}>>>`
    const rawB64 = zlib.gzipSync(Buffer.from(JSON.stringify({ op, ...payload }), 'utf8')).toString('base64')

    let cmd: string
    if (rawB64.length <= 3200) {
      const reqB64 = wrapLines(rawB64, 72)
      cmd = [
        `python3 ${this.helperPath} ${reqId} <<'__TS_REQ_${reqId}__'`,
        reqB64,
        `__TS_REQ_${reqId}__`
      ].join('\n')
    } else {
      const reqFile = `/tmp/orca-ts-req-${reqId}.b64`
      await this.terminalCall('terminal.sendText', {
        terminalId,
        text: `rm -f ${reqFile}`,
        enter: true
      })
      await sleep(35)
      for (let offset = 0; offset < rawB64.length; offset += 3200) {
        const part = wrapLines(rawB64.slice(offset, offset + 3200), 72)
        const stTok = crypto.randomBytes(3).toString('hex')
        const stOut = `TS_RC_${stTok}_OK`
        await this.terminalCall('terminal.sendText', {
          terminalId,
          text: `cat <<'__TS_RC__' >> ${reqFile}\n${part}\n__TS_RC__\nprintf 'TS_RC_%s_OK\\n' '${stTok}'`,
          enter: true
        })
        const stepDl = Date.now() + 10_000
        let ok = false
        while (Date.now() < stepDl) {
          await sleep(45)
          const read = await this.terminalCall('terminal.read', { terminalId, maxLines: 40 })
          if (stripAnsi((read.lines || []).join('\n')).includes(stOut)) {
            if (read.latestCursor != null) this.lastCursorByTerminal.set(terminalId, read.latestCursor)
            else if (read.nextCursor != null) this.lastCursorByTerminal.set(terminalId, read.nextCursor)
            ok = true
            break
          }
        }
        if (!ok) throw new Error(`Timed out staging remote payload for ${op}`)
      }
      cmd = `python3 ${this.helperPath} ${reqId} < ${reqFile} && rm -f ${reqFile}`
    }

    // Reuse cached cursor when available to save an extra baseline CLI round-trip
    let cursor: number | string | undefined = this.lastCursorByTerminal.get(terminalId)
    if (cursor == null && this.cliTerminals.has(terminalId)) {
      const baseline = await this.terminalCall('terminal.read', { terminalId, maxLines: 1 })
      cursor = baseline.latestCursor ?? baseline.nextCursor
    }
    let output = ''
    await this.terminalCall('terminal.sendText', {
      terminalId,
      text: cmd,
      enter: true
    })

    const deadline = Date.now() + timeoutMs
    let pollMs = 35
    while (Date.now() < deadline) {
      await sleep(pollMs)
      pollMs = Math.min(220, pollMs + 25)
      const read = await this.terminalCall('terminal.read', {
        terminalId,
        maxLines: 2000,
        cursor
      })
      if (read.status === 'exited') {
        throw new Error('Remote helper terminal exited mid-request')
      }
      if (cursor != null && read.truncated) throw new Error('Remote terminal output was truncated')
      const lines = stripAnsi((read.lines || []).join('\n'))
      if (cursor == null || read.nextCursor == null) output = lines
      else {
        output += lines + '\n'
        cursor = read.nextCursor
        this.lastCursorByTerminal.set(terminalId, cursor)
      }
      const joined = output
      const endIdx = joined.lastIndexOf(endMarker)
      if (endIdx < 0) continue
      const startIdx = joined.lastIndexOf(startMarker, endIdx)
      if (startIdx < 0) continue
      const b64Body = joined
        .slice(startIdx + startMarker.length, endIdx)
        .replace(/\s+/g, '')
      const parsed = JSON.parse(Buffer.from(b64Body, 'base64').toString('utf8')) as {
        ok: boolean
        result?: T
        error?: string
      }
      this.lastVerifiedAtByTerminal.set(terminalId, Date.now())
      if (!parsed.ok) {
        throw new Error(parsed.error || `Remote op ${op} failed`)
      }
      return parsed.result as T
    }
    throw new Error(`Remote op '${op}' timed out after ${Math.round(timeoutMs / 1000)}s`)
  }

  call<T = unknown>(
    workspaceId: string,
    op: string,
    payload: Record<string, unknown>,
    timeoutMs = 150_000
  ): Promise<T> {
    const run = async (): Promise<T> => {
      try {
        return await this.runOnce<T>(workspaceId, op, payload, timeoutMs, false)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        // If a cached terminal died or truncated while idle, recreate once and retry cleanly
        if (
          this.terminalByWorkspace.has(workspaceId) &&
          /exited|not found|truncated|closed|EPIPE/i.test(msg)
        ) {
          const deadId = this.terminalByWorkspace.get(workspaceId)
          this.terminalByWorkspace.delete(workspaceId)
          if (deadId) {
            this.lastVerifiedAtByTerminal.delete(deadId)
            this.lastCursorByTerminal.delete(deadId)
          }
          return await this.runOnce<T>(workspaceId, op, payload, timeoutMs, true)
        }
        throw err
      }
    }

    const next = this.queue.then(run, run)
    this.queue = next.catch(() => {})
    return next
  }

  async dispose(): Promise<void> {
    const entries = Array.from(this.terminalByWorkspace.values())
    this.terminalByWorkspace.clear()
    for (const terminalId of entries) {
      try {
        await this.terminalCall('terminal.close', { terminalId })
      } catch {
        // ignore
      }
    }
  }
}
