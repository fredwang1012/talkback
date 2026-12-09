"""The face box for the head-and-shoulders crop of a face upload (#109). Outside the voice and face package: it
needs Gemini and the upload spend cap (app/face_detect.py)."""
from fastapi import APIRouter, Depends, File, HTTPException, Request, UploadFile

from .. import deps, face_detect, users
from ..voiceface import deps as vdeps
from ..voiceface import faces


router = APIRouter()


@router.post("/api/faces/detect", dependencies=[Depends(vdeps.require_access)])
async def detect_face(request: Request, image: UploadFile = File(...)):
    """The main face's box ({x, y, w, h} as fractions, or null) for the head-and-shoulders crop (#109). Nothing is
    stored. Guarded like /api/books/describe: accounts only under PER_USER, a per-caller bucket here, and a global
    bucket, daily cap and budget reservation in face_detect."""
    users.require_account("Sign in to add faces.")
    if not deps.face_detect_bucket.allow(vdeps.rate_key(request)):
        raise HTTPException(429, "Too many photos at once; place the square yourself.")
    data = await image.read(faces.MAX_FACE_BYTES + 1)  # bounded read
    try:
        ext = faces.validate_image(data)
    except faces.FaceInputError as e:
        raise HTTPException(400, str(e))
    return {"face": await face_detect.detect(data, ext)}
