#!/usr/bin/env python3
"""
FlightRadar24 bridge used by server.js.

Node cannot talk to FlightRadar24 directly (it needs the Python package
`FlightRadarAPI`, which handles FR24's TLS fingerprinting / headers), so
server.js runs this script as a short-lived child process and reads one JSON
document from its stdout.

Five modes
----------
1. Live traffic around a point  (called every ~10 s by the server):

       python flight_bridge.py --lat 51.47 --lon -0.45 --radius-nm 25

   stdout: {"fetchedAt": <unix s>, "bounds": "...", "aircraft": [ {...}, ... ]}

2. Details for one flight        (called when you click a plane):

       python flight_bridge.py --details 42d5853c

   stdout: {"id": ..., "status": ..., "aircraft": {...}, "airline": {...},
            "origin": {...}, "destination": {...}, "times": {...}, "photo": ...}

3. Coordinates of an airport     (called when you type an airport code):

       python flight_bridge.py --airport JED

   stdout: {"iata": "JED", "icao": "OEJN", "name": ..., "city": ..., "country": ...,
            "lat": 21.67, "lon": 39.15, "elevationFt": 48}

4. Departures of an airport     (called by the flight tracker, see lib/tracker.js):

       python flight_bridge.py --departures JED [--page 1] [--limit 100]

   stdout: {"airport": {...}, "page": 1, "totalPages": 9, "flights": [ {...}, ... ]}
   Every flight has its number, codeshare numbers, the FlightRadar24 `id`
   (null until the aircraft is live), schedule times and status text.

5. Live search by flight number (fallback when a flight is no longer listed):

       python flight_bridge.py --find-live SV705

   stdout: {"flights": [{"id": ..., "flightNumber": ..., "from": "JED", "to": "RUH", ...}]}

On failure the script prints {"error": "...", "rateLimited": bool,
"notFound": bool} to stderr and exits with status 1. `notFound` is true when
FlightRadar24 does not know the airport code. `rateLimited` is true for HTTP 429 and for
Cloudflare blocks (which is what FlightRadar24 answers when it is called too
often); server.js then backs off instead of retrying immediately.
"""

import argparse
import json
import math
import sys
import time
from typing import Any, Dict, Optional

from FlightRadarAPI import FlightRadar24API
from FlightRadarAPI.errors import AirportNotFoundError, CloudflareError

METERS_PER_NM = 1852.0


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def build_api() -> FlightRadar24API:
    """Create an API client with a sensible tracker configuration."""
    api = FlightRadar24API(timeout=10)

    config = api.get_flight_tracker_config()
    config.limit = "1500"      # FR24 hard-caps responses at ~1500 flights
    config.maxage = "300"      # drop targets not heard from in the last 5 minutes
    config.vehicles = "0"      # airport ground vehicles
    config.gliders = "0"
    config.estimated = "0"     # extrapolated positions make interpolation jumpy
    api.set_flight_tracker_config(config)

    return api


def clean(value: Any) -> Any:
    """FlightRadarAPI reports missing fields as 'N/A' / '' ; normalise to None."""
    if value in (None, "", "N/A"):
        return None
    return value


def is_rate_limited(exc: Exception) -> bool:
    """True if `exc` means 'FlightRadar24 thinks we call it too often'."""
    if isinstance(exc, CloudflareError):
        return True
    text = f"{type(exc).__name__} {exc}"
    return "429" in text or "Too Many Requests" in text


# ---------------------------------------------------------------------------
# Mode 1: live traffic
# ---------------------------------------------------------------------------

def serialise(flight) -> Dict[str, Any]:
    """Turn a FlightRadarAPI `Flight` into the JSON shape the frontend uses."""
    on_ground = bool(flight.on_ground)

    return {
        "id": flight.id,                       # FR24's internal flight id
        "hex": clean(flight.icao_24bit),       # ICAO 24-bit transponder address
        "callsign": clean(flight.callsign),
        "flightNumber": clean(flight.number),  # e.g. "BA117"
        "registration": clean(flight.registration),
        "type": clean(flight.aircraft_code),   # ICAO type designator, e.g. "A320"
        "airline": clean(flight.airline_icao), # ICAO airline code, e.g. "BAW"
        "origin": clean(flight.origin_airport_iata),
        "destination": clean(flight.destination_airport_iata),
        "lat": flight.latitude,
        "lon": flight.longitude,
        "track": flight.heading or 0,          # degrees, 0 = north
        "altFt": 0 if on_ground else (flight.altitude or 0),
        "groundSpeedKt": flight.ground_speed or 0,
        "verticalSpeedFpm": flight.vertical_speed or 0,
        "onGround": on_ground,
        "squawk": clean(flight.squawk),
        "time": flight.time,                   # unix s of the last position report
    }


def fetch_traffic(lat: float, lon: float, radius_nm: float) -> Dict[str, Any]:
    """All aircraft inside the square of half-side `radius_nm` around a point."""
    api = build_api()
    bounds = api.get_bounds_by_point(lat, lon, radius_nm * METERS_PER_NM)

    flights = api.get_flights(bounds=bounds)

    aircraft = [
        serialise(f)
        for f in flights
        if isinstance(f.latitude, (int, float))
        and isinstance(f.longitude, (int, float))
    ]

    return {
        "fetchedAt": time.time(),
        "bounds": bounds,
        "aircraft": aircraft,
    }


# ---------------------------------------------------------------------------
# Mode 2: details for one flight
# ---------------------------------------------------------------------------

def dig(obj: Any, *path: str) -> Any:
    """Safe nested dict access: dig(d, 'a', 'b') == d['a']['b'] or None."""
    for key in path:
        if not isinstance(obj, dict):
            return None
        obj = obj.get(key)
    return obj


def airport_summary(airport: Optional[dict]) -> Optional[Dict[str, Any]]:
    """Reduce FR24's big airport object to the few fields the UI shows."""
    if not airport:
        return None
    return {
        "name": airport.get("name"),
        "iata": dig(airport, "code", "iata"),
        "icao": dig(airport, "code", "icao"),
        "city": dig(airport, "position", "region", "city"),
        "country": dig(airport, "position", "country", "name"),
        "terminal": dig(airport, "info", "terminal"),
        "gate": dig(airport, "info", "gate"),
        "lat": dig(airport, "position", "latitude"),
        "lon": dig(airport, "position", "longitude"),
        "tzOffsetSec": dig(airport, "timezone", "offset"),
        "elevationFt": dig(airport, "position", "altitude"),
    }


def haversine_nm(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Great-circle distance in nautical miles."""
    r = 3440.065  # mean earth radius in nm
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dphi = p2 - p1
    dlmb = math.radians(lon2 - lon1)
    a = math.sin(dphi / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dlmb / 2) ** 2
    return 2 * r * math.asin(min(1.0, math.sqrt(a)))


def summarise_trail(trail: list) -> Dict[str, Any]:
    """
    Reduce FR24's trail (newest point first) to what the tracker needs:

      points            number of trail points
      maxAltFt          highest altitude seen (has it been airborne?)
      maxSpeedKt        fastest ground speed seen (has it moved at all?)
      verticalSpeedFpm  climb / descent rate from the newest point and one
                        at least 40 s older (None if there is none)
      stoppedForSec     how long the aircraft has been (almost) stationary,
                        0 while it is moving
      distanceFlownNm   length of the whole recorded track
    """
    pts = [p for p in trail if isinstance(p, dict) and isinstance(p.get("lat"), (int, float))
           and isinstance(p.get("lng"), (int, float)) and isinstance(p.get("ts"), (int, float))]
    if not pts:
        return {"points": 0, "maxAltFt": 0, "maxSpeedKt": 0, "verticalSpeedFpm": None,
                "stoppedForSec": 0, "distanceFlownNm": 0.0}

    newest = pts[0]
    alts = [p.get("alt") or 0 for p in pts]
    speeds = [p.get("spd") or 0 for p in pts]

    vertical = None
    for older in pts[1:]:
        dt = newest["ts"] - older["ts"]
        if dt >= 40:
            vertical = round(((newest.get("alt") or 0) - (older.get("alt") or 0)) / dt * 60)
            break

    stopped = 0
    if (newest.get("spd") or 0) < 3:
        moving = next((p for p in pts if (p.get("spd") or 0) >= 3), None)
        reference = moving["ts"] if moving else pts[-1]["ts"]
        stopped = max(0, newest["ts"] - reference)

    flown = sum(
        haversine_nm(a["lat"], a["lng"], b["lat"], b["lng"])
        for a, b in zip(pts, pts[1:])
    )

    return {
        "points": len(pts),
        "maxAltFt": max(alts),
        "maxSpeedKt": max(speeds),
        "verticalSpeedFpm": vertical,
        "stoppedForSec": stopped,
        "distanceFlownNm": round(flown, 1),
    }


def fetch_details(flight_id: str) -> Dict[str, Any]:
    """Aircraft model name, airline name, airports and times for one flight."""
    api = build_api()

    # get_flight_details() only needs `.id`, so a tiny stand-in is enough and
    # avoids a second request just to rebuild a Flight object.
    class _FlightRef:  # noqa: D401 - tiny adapter
        id = flight_id

    raw = api.get_flight_details(_FlightRef())

    thumbs = dig(raw, "aircraft", "images", "thumbnails") or []
    photo = None
    if thumbs:
        first = thumbs[0]
        photo = {
            "src": first.get("src"),
            "link": first.get("link"),
            "credit": first.get("copyright"),
            "source": first.get("source"),
        }

    trail = raw.get("trail") or []
    position = None
    if trail and isinstance(trail[0], dict):
        p = trail[0]
        position = {
            "lat": p.get("lat"),
            "lon": p.get("lng"),
            "altFt": p.get("alt") or 0,
            "speedKt": p.get("spd") or 0,
            "heading": p.get("hd") or 0,
            "ts": p.get("ts"),
        }

    return {
        "id": flight_id,
        "position": position,
        "trail": summarise_trail(trail),
        "statusType": dig(raw, "status", "generic", "status", "text"),
        "flightNumber": dig(raw, "identification", "number", "default"),
        "callsign": dig(raw, "identification", "callsign"),
        "status": dig(raw, "status", "text"),
        "live": dig(raw, "status", "live"),
        "aircraft": {
            "code": dig(raw, "aircraft", "model", "code"),
            "model": dig(raw, "aircraft", "model", "text"),
            "registration": dig(raw, "aircraft", "registration"),
            "age": dig(raw, "aircraft", "age"),
        },
        "airline": {
            "name": dig(raw, "airline", "name"),
            "iata": dig(raw, "airline", "code", "iata"),
            "icao": dig(raw, "airline", "code", "icao"),
        },
        "origin": airport_summary(dig(raw, "airport", "origin")),
        "destination": airport_summary(dig(raw, "airport", "destination")),
        "times": {
            "scheduledDeparture": dig(raw, "time", "scheduled", "departure"),
            "scheduledArrival": dig(raw, "time", "scheduled", "arrival"),
            "realDeparture": dig(raw, "time", "real", "departure"),
            "realArrival": dig(raw, "time", "real", "arrival"),
            "estimatedArrival": dig(raw, "time", "estimated", "arrival"),
            "eta": dig(raw, "time", "other", "eta") or None,
            "updated": dig(raw, "time", "other", "updated"),
        },
        "photo": photo,
    }


# ---------------------------------------------------------------------------
# Mode 3: coordinates of an airport
# ---------------------------------------------------------------------------

def airport_from_details(code: str, details: Dict[str, Any]) -> Dict[str, Any]:
    """Flatten the `pluginData.details` block of an airport response."""
    info = dig(details, "airport", "pluginData", "details") or {}
    lat = dig(info, "position", "latitude")
    lon = dig(info, "position", "longitude")
    if not isinstance(lat, (int, float)) or not isinstance(lon, (int, float)):
        raise AirportNotFoundError(f"FlightRadar24 has no position for the airport '{code}'.")

    return {
        "iata": clean(dig(info, "code", "iata")),
        "icao": clean(dig(info, "code", "icao")),
        "name": clean(info.get("name")),
        "city": clean(dig(info, "position", "region", "city")),
        "country": clean(dig(info, "position", "country", "name")),
        "lat": lat,
        "lon": lon,
        "elevationFt": clean(dig(info, "position", "elevation")),
        "tzOffsetSec": dig(info, "timezone", "offset"),
        "tzName": dig(info, "timezone", "name"),
    }


def fetch_airport(code: str) -> Dict[str, Any]:
    """Position, name and time zone of an airport from its IATA (JED) or ICAO (OEJN) code."""
    api = build_api()

    # Raises AirportNotFoundError for unknown codes.
    return airport_from_details(code, api.get_airport_details(code, flight_limit=1))


# ---------------------------------------------------------------------------
# Mode 4: departures of an airport (flight tracker)
# ---------------------------------------------------------------------------

def departure_row(item: dict) -> Dict[str, Any]:
    """One row of an airport's departure board, reduced to what the tracker uses."""
    flight = item.get("flight") or {}
    ident = flight.get("identification") or {}
    codeshare = [c for c in (ident.get("codeshare") or []) if isinstance(c, str)]

    return {
        "flightNumber": dig(ident, "number", "default"),
        "codeshare": codeshare,
        "id": ident.get("id"),                     # None until the aircraft is live
        "callsign": ident.get("callsign"),
        "statusText": dig(flight, "status", "text"),
        "statusType": dig(flight, "status", "generic", "status", "text"),
        "live": bool(dig(flight, "status", "live")),
        "scheduledDeparture": dig(flight, "time", "scheduled", "departure"),
        "estimatedDeparture": dig(flight, "time", "estimated", "departure"),
        "realDeparture": dig(flight, "time", "real", "departure"),
        "scheduledArrival": dig(flight, "time", "scheduled", "arrival"),
        "destination": airport_summary(dig(flight, "airport", "destination")),
        "aircraft": {
            "code": dig(flight, "aircraft", "model", "code"),
            "model": dig(flight, "aircraft", "model", "text"),
            "registration": dig(flight, "aircraft", "registration"),
        },
        "airline": dig(flight, "airline", "name"),
    }


def fetch_departures(code: str, page: int, limit: int) -> Dict[str, Any]:
    """The departure board of an airport (one page, `limit` flights per page)."""
    api = build_api()
    details = api.get_airport_details(code, flight_limit=limit, page=page)

    board = dig(details, "airport", "pluginData", "schedule", "departures") or {}
    return {
        "fetchedAt": time.time(),
        "airport": airport_from_details(code, details),
        "page": dig(board, "page", "current") or page,
        "totalPages": dig(board, "page", "total") or 1,
        "flights": [departure_row(item) for item in (board.get("data") or [])],
    }


# ---------------------------------------------------------------------------
# Mode 5: live search by flight number (tracker fallback)
# ---------------------------------------------------------------------------

def find_live(flight_number: str) -> Dict[str, Any]:
    """Aircraft that are live right now and fly under this flight number."""
    api = build_api()
    wanted = flight_number.replace(" ", "").upper()
    result = api.search(wanted, limit=25)

    flights = []
    for hit in result.get("live") or []:
        detail = hit.get("detail") or {}
        number = (detail.get("flight") or "").upper()
        if number != wanted or not hit.get("id"):
            continue
        flights.append({
            "id": hit["id"],
            "flightNumber": number,
            "callsign": detail.get("callsign"),
            "from": detail.get("schd_from"),
            "to": detail.get("schd_to"),
            "type": detail.get("ac_type"),
            "registration": detail.get("reg"),
        })
    return {"flights": flights}


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawTextHelpFormatter)
    parser.add_argument("--lat", type=float)
    parser.add_argument("--lon", type=float)
    parser.add_argument("--radius-nm", type=float, default=25.0)
    parser.add_argument("--details", metavar="FLIGHT_ID",
                        help="fetch details for one FlightRadar24 flight id")
    parser.add_argument("--airport", metavar="CODE",
                        help="look up the coordinates of an airport (IATA or ICAO code)")
    parser.add_argument("--departures", metavar="CODE",
                        help="departure board of an airport (IATA or ICAO code)")
    parser.add_argument("--page", type=int, default=1, help="page of the departure board")
    parser.add_argument("--limit", type=int, default=100, help="flights per departure page")
    parser.add_argument("--find-live", metavar="FLIGHT_NUMBER",
                        help="find live aircraft by flight number, e.g. SV705")
    args = parser.parse_args()

    try:
        if args.details:
            result = fetch_details(args.details)
        elif args.airport:
            result = fetch_airport(args.airport)
        elif args.departures:
            result = fetch_departures(args.departures, max(1, args.page), min(100, max(1, args.limit)))
        elif args.find_live:
            result = find_live(args.find_live)
        elif args.lat is not None and args.lon is not None:
            result = fetch_traffic(args.lat, args.lon, args.radius_nm)
        else:
            parser.error("give --lat and --lon, --details ID, --airport CODE, --departures CODE or --find-live NUMBER")
            return 2
    except Exception as exc:  # noqa: BLE001 - report everything to the caller
        json.dump(
            {
                "error": f"{type(exc).__name__}: {exc}",
                "rateLimited": is_rate_limited(exc),
                "notFound": isinstance(exc, (AirportNotFoundError, ValueError)),
            },
            sys.stderr,
        )
        return 1

    json.dump(result, sys.stdout, separators=(",", ":"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
