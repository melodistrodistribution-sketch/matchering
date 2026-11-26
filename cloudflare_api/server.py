"""Container-only HTTP adapter for the unchanged Matchering processing engine."""

from __future__ import annotations

import logging
import os
import re
import shutil
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse

import matchering as mg

logger = logging.getLogger("matchering.container")
app = FastAPI(title="Matchering Container API", docs_url=None, redoc_url=None)
JOB_ROOT = Path(os.environ.get("MATCHERING_JOB_DIR", "/tmp/matchering-jobs"))
JOB_ROOT.mkdir(parents=True, exist_ok=True)
MAX_UPLOAD_BYTES = 100 * 1024 * 1024
JOB_ID_PATTERN = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="matchering")
_lock = threading.RLock()
_jobs: dict[str, dict[str, Any]] = {}


def _job_id(value: str) -> str:
    if not JOB_ID_PATTERN.fullmatch(value):
        raise HTTPException(status_code=404, detail="Job not found")
    return value


def _is_wav(path: Path) -> bool:
    with path.open("rb") as audio:
        header = audio.read(12)
    return len(header) == 12 and header[8:12] == b"WAVE" and header[:4] in (
        b"RIFF",
        b"RF64",
        b"RIFX",
    )


async def _save_upload(upload: UploadFile, destination: Path) -> None:
    size = 0
    with destination.open("wb") as output:
        while chunk := await upload.read(1024 * 1024):
            size += len(chunk)
            if size > MAX_UPLOAD_BYTES:
                destination.unlink(missing_ok=True)
                raise HTTPException(status_code=413, detail="WAV exceeds the 100 MiB limit")
            output.write(chunk)
    if not _is_wav(destination):
        destination.unlink(missing_ok=True)
        raise HTTPException(status_code=415, detail="Only valid WAV files are accepted")


def _run_mastering(
    job_id: str, job_dir: Path, bit_depths: list[int]
) -> None:
    with _lock:
        _jobs[job_id]["state"] = "processing"
        _jobs[job_id]["progress"] = 5
    try:
        results = [
            (mg.pcm16 if depth == 16 else mg.pcm24)(str(job_dir / f"mastered-{depth}.wav"))
            for depth in bit_depths
        ]
        mg.process(
            target=str(job_dir / "target.wav"),
            reference=str(job_dir / "reference.wav"),
            results=results,
            preview_target=mg.pcm16(str(job_dir / "preview-target.wav")),
            preview_result=mg.pcm16(str(job_dir / "preview-mastered.wav")),
        )
        with _lock:
            _jobs[job_id].update(state="completed", progress=100)
    except Exception:
        logger.exception("Matchering processing failed for job %s", job_id)
        with _lock:
            _jobs[job_id].update(
                state="failed",
                progress=100,
                error="Mastering failed. Check that both WAV files are valid stereo audio.",
            )


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/ping")
def ping() -> dict[str, str]:
    return {"status": "ok"}


@app.post("/internal/jobs", status_code=202)
async def create_job(
    job_id: str = Form(...),
    bit_depths: str = Form("16,24"),
    target: UploadFile = File(...),
    reference: UploadFile = File(...),
) -> dict[str, Any]:
    job_id = _job_id(job_id)
    try:
        parsed_depths = sorted({int(value.strip()) for value in bit_depths.split(",")})
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="Invalid bit depth") from exc
    if not parsed_depths or any(depth not in (16, 24) for depth in parsed_depths):
        raise HTTPException(status_code=400, detail="Bit depths must be 16 and/or 24")

    with _lock:
        existing = _jobs.get(job_id)
        if existing:
            return dict(existing)
        job_dir = JOB_ROOT / job_id
        job_dir.mkdir(mode=0o700, parents=True, exist_ok=True)

    try:
        await _save_upload(target, job_dir / "target.wav")
        await _save_upload(reference, job_dir / "reference.wav")
    except Exception:
        shutil.rmtree(job_dir, ignore_errors=True)
        raise
    finally:
        await target.close()
        await reference.close()

    record = {
        "id": job_id,
        "state": "queued",
        "progress": 0,
        "bit_depths": parsed_depths,
        "error": None,
    }
    with _lock:
        _jobs[job_id] = record
        _executor.submit(_run_mastering, job_id, job_dir, parsed_depths)
    return dict(record)


@app.get("/internal/jobs/{job_id}")
def get_job(job_id: str) -> dict[str, Any]:
    job_id = _job_id(job_id)
    with _lock:
        job = _jobs.get(job_id)
        if not job:
            raise HTTPException(status_code=404, detail="Job not found")
        return dict(job)


@app.get("/internal/jobs/{job_id}/previews/{kind}")
def get_preview(job_id: str, kind: str) -> FileResponse:
    job_id = _job_id(job_id)
    if kind not in ("target", "mastered"):
        raise HTTPException(status_code=404, detail="Preview not found")
    with _lock:
        job = _jobs.get(job_id)
        if not job or job["state"] != "completed":
            raise HTTPException(status_code=409, detail="Preview is not ready")
    path = JOB_ROOT / job_id / f"preview-{kind}.wav"
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Preview not found")
    return FileResponse(path, media_type="audio/wav", filename=f"{kind}-preview.wav")


@app.get("/internal/jobs/{job_id}/downloads/{bit_depth}")
def get_mastered_file(job_id: str, bit_depth: int) -> FileResponse:
    job_id = _job_id(job_id)
    if bit_depth not in (16, 24):
        raise HTTPException(status_code=404, detail="Mastered file not found")
    with _lock:
        job = _jobs.get(job_id)
        if not job or job["state"] != "completed" or bit_depth not in job["bit_depths"]:
            raise HTTPException(status_code=404, detail="Mastered file not found")
    path = JOB_ROOT / job_id / f"mastered-{bit_depth}.wav"
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Mastered file not found")
    return FileResponse(
        path,
        media_type="audio/wav",
        filename=f"mastered-{bit_depth}bit.wav",
    )


@app.delete("/internal/jobs/{job_id}", status_code=204)
def delete_job(job_id: str) -> None:
    job_id = _job_id(job_id)
    with _lock:
        _jobs.pop(job_id, None)
    shutil.rmtree(JOB_ROOT / job_id, ignore_errors=True)
