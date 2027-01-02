"""Galaxy HTTP client policy."""

from typing import Any
from urllib.parse import urlsplit

import requests
from bioblend.galaxy import GalaxyInstance as BioBlendGalaxyInstance


def normalize_galaxy_url(url: str) -> str:
    parsed = urlsplit(url)
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or "?" in url
        or "#" in url
        or "\\" in url
        or any(character.isspace() or ord(character) < 32 for character in url)
    ):
        raise ValueError("Galaxy URL must be HTTP(S), without credentials, query, or fragment.")
    return url.rstrip("/") + "/"


# Seconds to connect, and seconds without a byte of the answer. bioblend and tusclient wait for
# ever otherwise, and a request that never ends keeps its worker thread and the process with it.
# The TypeScript server's fetch gives up after the same times.
REQUEST_TIMEOUT = (10.0, 300.0)

# Every call to a Galaxy waits for its version while it is unknown, one at a time.
VERSION_TIMEOUT = 10.0


class GalaxyInstance(BioBlendGalaxyInstance):
    """bioblend's client with a time limit, and GETs that never follow a redirect elsewhere."""

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        # bioblend types this as a float and hands it to requests, which also takes the pair.
        self.timeout = REQUEST_TIMEOUT  # type: ignore[assignment]

    def make_get_request(self, url: str, **kwargs: Any) -> requests.Response:
        kwargs["allow_redirects"] = False
        if url == f"{self.url}/version":
            kwargs.setdefault("timeout", VERSION_TIMEOUT)
        return super().make_get_request(url, **kwargs)
