"""Client TGTG custom avec bypass Datadome."""
import time
import secrets
import logging
from urllib.parse import urlparse, parse_qs
from typing import Optional, Dict, List

import requests

log = logging.getLogger(__name__)

BASE_URL = "https://apptoogoodtogo.com/api"
DATADOME_SDK_URL = "https://api-sdk.datadome.co/sdk/"
DATADOME_KEY = "1D42C2CA6131C526E09F294FE96F94"

USER_AGENT = (
    "TooGoodToGo/24.8.11 Dalvik/2.1.0 "
    "(Linux; U; Android 14; Pixel 7 Build/AD1A.240905.004)"
)

HEADERS = {
    "Accept": "application/json",
    "Accept-Language": "fr-FR",
    "Content-Type": "application/json",
    "User-Agent": USER_AGENT,
    "Accept-Encoding": "gzip",
}

MAX_POLLING_TRIES = 24
POLLING_WAIT_SEC = 5


class TGTGError(Exception):
    pass


class TGTGPollingTimeout(TGTGError):
    pass


class TGTGClient:
    def __init__(
        self,
        email: str = "",
        access_token: str = "",
        refresh_token: str = "",
        datadome_cookie: str = "",
    ):
        self.email = email
        self.access_token = access_token
        self.refresh_token = refresh_token
        self.datadome_cookie = datadome_cookie

        self.session = requests.Session()
        self.session.headers.update(HEADERS)
        if datadome_cookie:
            self.session.cookies.set("datadome", datadome_cookie, domain=".apptoogoodtogo.com")

    # -------------------------------------------------------------------------
    # Datadome
    # -------------------------------------------------------------------------

    def _get_datadome_cookie(self, cid: str, referer: str) -> str:
        """Appelle le SDK Datadome pour obtenir un cookie valide."""
        try:
            resp = requests.post(
                DATADOME_SDK_URL,
                data={
                    "cid": cid,
                    "ddk": DATADOME_KEY,
                    "request": referer,
                    "ddv": "4.5.3",
                    "ua": USER_AGENT,
                    "d_ifv": secrets.token_hex(16),
                    "jsMode": "false",
                },
                headers={"Content-Type": "application/x-www-form-urlencoded"},
                timeout=15,
            )
            # Le cookie est dans le body JSON sous forme "datadome=<val>; ..."
            cookie = resp.cookies.get("datadome")
            if not cookie:
                try:
                    body = resp.json()
                    cookie_str = body.get("cookie", "")
                    # Extraire la valeur : "datadome=<val>; Max-Age=..."
                    if cookie_str.startswith("datadome="):
                        cookie = cookie_str.split(";")[0].replace("datadome=", "").strip()
                except Exception:
                    pass
            if cookie:
                self.datadome_cookie = cookie
                self.session.cookies.set("datadome", cookie, domain=".apptoogoodtogo.com")
                log.info("[✓] Cookie Datadome obtenu")
                return cookie
            log.warning(f"[⚠] Datadome SDK n'a pas retourné de cookie: {resp.status_code} {resp.text[:200]}")
        except Exception as e:
            log.error(f"Erreur Datadome SDK: {e}")
        return ""

    def _handle_403(self, resp: requests.Response) -> bool:
        """Tente de résoudre un 403 Datadome. Retourne True si cookie obtenu."""
        try:
            data = resp.json()
            dd_url = data.get("url", "")
            if not dd_url:
                return False

            parsed = urlparse(dd_url)
            params = parse_qs(parsed.query)
            cid = params.get("cid", [None])[0]
            referer = params.get("referer", [resp.url])[0]

            if not cid:
                return False

            log.info(f"[→] Résolution Datadome pour: {referer}")
            cookie = self._get_datadome_cookie(cid, referer)
            return bool(cookie)
        except Exception as e:
            log.error(f"_handle_403 échoué: {e}")
            return False

    def _build_headers(self, auth: bool = False) -> dict:
        headers = dict(HEADERS)
        if auth and self.access_token:
            headers["Authorization"] = f"Bearer {self.access_token}"
        if self.datadome_cookie:
            headers["Cookie"] = f"datadome={self.datadome_cookie}"
        return headers

    def _post(self, endpoint: str, body: dict, auth: bool = False) -> requests.Response:
        """POST avec retry automatique si 403 Datadome."""
        url = f"{BASE_URL}/{endpoint}"

        resp = requests.post(url, json=body, headers=self._build_headers(auth), timeout=30)

        if resp.status_code == 403 and self._handle_403(resp):
            resp = requests.post(url, json=body, headers=self._build_headers(auth), timeout=30)

        # Mémoriser le cookie Datadome mis à jour si TGTG en renvoie un
        dd = resp.cookies.get("datadome")
        if dd:
            self.datadome_cookie = dd

        return resp

    # -------------------------------------------------------------------------
    # Auth
    # -------------------------------------------------------------------------

    def login(self) -> str:
        """Envoie le magic link. Retourne le polling_id."""
        resp = self._post("auth/v5/authByEmail", {
            "device_type": "ANDROID",
            "email": self.email,
        })

        if resp.status_code not in (200, 202):
            raise TGTGError(f"authByEmail échoué: {resp.status_code} {resp.text[:300]}")

        data = resp.json()
        state = data.get("state")

        if state == "TERMS":
            raise TGTGError("Tu dois accepter les CGU sur l'app TGTG d'abord.")

        if state != "WAIT":
            raise TGTGError(f"État inattendu: {state} — {data}")

        # Récupérer le cookie Datadome de la réponse si présent
        dd = resp.cookies.get("datadome")
        if dd:
            self.datadome_cookie = dd
            self.session.cookies.set("datadome", dd, domain=".apptoogoodtogo.com")

        return data["polling_id"]

    def poll_login(self, polling_id: str) -> Dict:
        """Poll jusqu'au clic sur le lien. Retourne les credentials."""
        for attempt in range(MAX_POLLING_TRIES):
            time.sleep(POLLING_WAIT_SEC)

            resp = self._post("auth/v5/authByRequestPollingId", {
                "device_type": "ANDROID",
                "email": self.email,
                "request_polling_id": polling_id,
            })

            if resp.status_code == 202:
                log.info(f"[⏳] Polling {attempt + 1}/{MAX_POLLING_TRIES} — en attente du clic...")
                continue

            if resp.status_code == 200:
                data = resp.json()
                self.access_token = data["access_token"]
                self.refresh_token = data["refresh_token"]
                dd = resp.cookies.get("datadome")
                if dd:
                    self.datadome_cookie = dd
                    self.session.cookies.set("datadome", dd, domain=".apptoogoodtogo.com")
                return self.get_credentials()

            raise TGTGError(f"Polling échoué: {resp.status_code} {resp.text[:300]}")

        raise TGTGPollingTimeout("Délai expiré — clique sur le lien dans les 2 minutes.")

    def get_credentials(self) -> Dict:
        return {
            "access_token": self.access_token,
            "refresh_token": self.refresh_token,
            "datadome_cookie": self.datadome_cookie,
        }

    # -------------------------------------------------------------------------
    # Token refresh
    # -------------------------------------------------------------------------

    def refresh_token_if_needed(self):
        try:
            resp = self._post("token/v1/refresh", {
                "refresh_token": self.refresh_token,
            })
            if resp.status_code == 200:
                data = resp.json()
                self.access_token = data["access_token"]
                if "refresh_token" in data:
                    self.refresh_token = data["refresh_token"]
                log.info("[✓] Token rafraîchi")
        except Exception as e:
            log.error(f"Refresh token échoué: {e}")

    # -------------------------------------------------------------------------
    # Items
    # -------------------------------------------------------------------------

    def get_items(self, page_size: int = 400, favorites_only: bool = False) -> List[dict]:
        resp = self._post("item/v8/", {
            "favorites_only": favorites_only,
            "page_size": page_size,
            "page": 1,
            "discover": False,
            "with_stock_only": False,
        }, auth=True)

        if resp.status_code == 401:
            self.refresh_token_if_needed()
            resp = self._post("item/v8/", {
                "favorites_only": favorites_only,
                "page_size": page_size,
                "page": 1,
                "discover": False,
                "with_stock_only": False,
            }, auth=True)

        if resp.status_code != 200:
            raise TGTGError(f"get_items échoué: {resp.status_code} {resp.text[:300]}")

        return resp.json().get("items", [])
