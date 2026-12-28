import io
import uuid

from PIL import Image, ImageCms, ImageOps, UnidentifiedImageError

Image.MAX_IMAGE_PIXELS = 60_000_000  # refuse decompression bombs

AVATAR_SIZE = 320


class BadImage(ValueError):
    pass


def _in_srgb(img: Image.Image) -> Image.Image:
    """The photo in the colours every screen assumes. iPhones save theirs in Display P3, which looks
    faded once the profile that says so is gone."""
    profile = img.info.get("icc_profile")
    if not profile or img.mode not in ("RGB", "RGBA", "L", "CMYK"):
        return img
    try:
        return ImageCms.profileToProfile(
            img,
            ImageCms.ImageCmsProfile(io.BytesIO(profile)),
            ImageCms.createProfile("sRGB"),
            outputMode="RGBA" if img.mode == "RGBA" else "RGB",
        )
    except (ImageCms.PyCMSError, OSError, ValueError):
        return img  # a broken profile: show the numbers as they are


def open_image(data: bytes) -> Image.Image:
    try:
        img = Image.open(io.BytesIO(data))
        img.load()
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError) as e:
        raise BadImage("That file isn't a photo we can read") from e
    # Respect phone camera rotation, then drop metadata such as GPS location and comments (at the end).
    img = _in_srgb(ImageOps.exif_transpose(img))
    if img.mode not in ("RGB", "L"):
        background = Image.new("RGB", img.size, (255, 255, 255))
        rgba = img.convert("RGBA")
        background.paste(rgba, mask=rgba.split()[-1])
        img = background
    img = img.convert("RGB")
    # Saving a JPEG writes the original's comment into it again, unless it's forgotten here.
    img.info = {}
    return img


def make_avatar(data: bytes) -> tuple[str, bytes]:
    """Center-crop to a square and shrink. Returns (key, jpeg bytes)."""
    img = ImageOps.fit(open_image(data), (AVATAR_SIZE, AVATAR_SIZE), Image.Resampling.LANCZOS)
    out = io.BytesIO()
    img.save(out, "JPEG", quality=86, optimize=True, progressive=True)
    return f"avatars/{uuid.uuid4().hex}.jpg", out.getvalue()


STICKER_SIZE = 384


def make_sticker(data: bytes) -> tuple[str, bytes]:
    """Keep transparency, fit inside a square, store as PNG. Returns (key, png bytes)."""
    try:
        img = Image.open(io.BytesIO(data))
        img.load()
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError) as e:
        raise BadImage("That file isn't a picture we can read") from e
    img = ImageOps.exif_transpose(img).convert("RGBA")
    img.thumbnail((STICKER_SIZE, STICKER_SIZE), Image.Resampling.LANCZOS)
    out = io.BytesIO()
    img.save(out, "PNG", optimize=True)  # PNG carries no location metadata
    return f"stickers/{uuid.uuid4().hex}.png", out.getvalue()


COVER_MAX_SIDE = 1280


def make_cover(data: bytes) -> tuple[str, bytes]:
    """A cover picture chosen for a video: a frame from it, or a photo. Returns (key, jpeg bytes)."""
    img = open_image(data)
    img.thumbnail((COVER_MAX_SIDE, COVER_MAX_SIDE), Image.Resampling.LANCZOS)
    out = io.BytesIO()
    img.save(out, "JPEG", quality=86, optimize=True, progressive=True)
    return f"videos/covers/{uuid.uuid4().hex}.jpg", out.getvalue()
