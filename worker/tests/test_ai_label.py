import io

import pytest
from fastapi.testclient import TestClient
from PIL import Image
from PIL.PngImagePlugin import PngInfo

from app import ai_label, main, media, storage

SOURCE = "http://cv.iptc.org/newscodes/digitalsourcetype/"
SETTINGS = "a red fox\nNegative prompt: blurry\nSteps: 20, Sampler: Euler a, CFG scale: 7, Seed: 1"


def _jpeg(xmp="", exif=None):
    out = io.BytesIO()
    Image.new("RGB", (64, 48), (10, 120, 200)).save(out, "JPEG", xmp=xmp.encode(), **({"exif": exif} if exif else {}))
    return out.getvalue()


def _png(**text):
    info = PngInfo()
    for k, v in text.items():
        info.add_text(k, v)
    out = io.BytesIO()
    Image.new("RGB", (64, 48)).save(out, "PNG", pnginfo=info)
    return out.getvalue()


def _user_comment(text, encoding):
    exif = Image.Exif()
    exif[0x8769] = {0x9286: b"UNICODE\0" + text.encode(encoding)}
    return exif


@pytest.mark.parametrize(
    "data, label",
    [
        (_jpeg(), ""),
        (_jpeg(SOURCE + "digitalCapture"), ""),
        (_jpeg(SOURCE + "computationalCapture"), ""),
        (_jpeg(SOURCE + "trainedAlgorithmicMedia"), "generated"),
        (_jpeg(SOURCE + "compositeWithTrainedAlgorithmicMedia"), "edited"),
        # A camera's photo with something generated put in.
        (_jpeg(SOURCE + "digitalCapture " + SOURCE + "trainedAlgorithmicMedia"), "edited"),
        (_png(parameters=SETTINGS), "generated"),
        (_png(prompt='{"3": {"class_type": "KSampler", "inputs": {}}}'), "generated"),
        (_jpeg(exif=_user_comment(SETTINGS, "utf-16-be")), "generated"),
        (_jpeg(exif=_user_comment(SETTINGS, "utf-16-le")), "generated"),
        # Words about it aren't a label.
        (_png(Comment="Steps: first a sketch, then ink. Not made with AI"), ""),
    ],
)
def test_reads_what_a_file_says(tmp_path, data, label):
    src = tmp_path / "file"
    src.write_bytes(data)
    assert ai_label.read(str(src)) == label


def test_the_label_is_reported_and_taken_out(tmp_path):
    src = tmp_path / "x.jpg"
    src.write_bytes(_jpeg(SOURCE + "trainedAlgorithmicMedia"))
    out = media.process_file(str(src), "image/jpeg", "x.jpg")
    assert out.meta()["ai_label"] == "generated"
    assert b"trainedAlgorithmicMedia" not in out.data


def test_an_empty_file_says_nothing(tmp_path):
    src = tmp_path / "x"
    src.write_bytes(b"")
    assert ai_label.read(str(src)) == ""


@pytest.mark.parametrize("route", ["avatar", "sticker", "cover"])
def test_pictures_of_ones_own_cant_be_ai_made(monkeypatch, route):
    monkeypatch.setattr(storage, "put", lambda key, *_: f"/media/{key}")
    client = TestClient(main.app)

    def send(data):
        return client.post(f"/images/{route}", files={"file": ("x.jpg", data, "image/jpeg")})

    refused = send(_jpeg(SOURCE + "trainedAlgorithmicMedia"))
    assert refused.status_code == 400 and "AI made it" in refused.json()["detail"]
    assert send(_jpeg()).status_code == 200
    edited = send(_jpeg(SOURCE + "compositeWithTrainedAlgorithmicMedia"))
    assert edited.status_code == 200
    if route == "cover":
        assert edited.json()["ai_label"] == "edited"
