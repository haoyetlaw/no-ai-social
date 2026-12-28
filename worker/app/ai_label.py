"""What a file says about itself: whether AI made it, or was used to change it.

Most AI tools write this into their files, as the IPTC "digital source type" (in XMP or in signed
Content Credentials) or as the settings the picture was made with. We take all of that out when we
convert an upload, so it has to be read first.

It only finds files that still carry their label. A screenshot, or passing the file through another
app, takes it off, so finding nothing proves nothing. web/src/lib/aiLabel.js does the same for photos
that are made smaller in the browser: keep the two alike.
"""

import mmap
import re

GENERATED = "generated"
EDITED = "edited"

# https://cv.iptc.org/newscodes/digitalsourcetype
_MADE = re.compile(rb"trainedAlgorithmicMedia")
# A camera's photo with a part made by AI, such as an object taken out.
_CHANGED = re.compile(rb"compositeWithTrainedAlgorithmicMedia")
_CAMERA = re.compile(rb"digitalsourcetype/(?:digitalCapture|computationalCapture|compositeCapture)")
# The settings Stable Diffusion apps leave: as text, as UTF-16 (in EXIF), or as ComfyUI's steps.
_SETTINGS = re.compile(
    rb"Steps: \d+, Sampler: |S\0t\0e\0p\0s\0:\0 \0[\0-9, ]{2,16}S\0a\0m\0p\0l\0e\0r\0:|\"class_type\": ?\"KSampler"
)


def of(data: bytes | mmap.mmap) -> str:
    """ "generated", "edited", or "" when the file doesn't say."""
    if _CHANGED.search(data):
        return EDITED
    if _MADE.search(data):
        return EDITED if _CAMERA.search(data) else GENERATED
    return GENERATED if _SETTINGS.search(data) else ""


def read(path: str) -> str:
    """The same for a file on disk, without loading all of it."""
    with open(path, "rb") as f:
        try:
            data = mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ)
        except ValueError:  # an empty file
            return ""
        with data:
            return of(data)
