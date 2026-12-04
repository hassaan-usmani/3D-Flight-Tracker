"""
flight_track_alt.py - standalone experiment (NOT used by the web app).

Same idea as flight_track.py, but it works around FlightRadar24's cap of
~1500 flights per request: it raises the limits, enables every data source
(ADS-B, MLAT, satellite, ground) and splits Saudi Arabia into four quadrants,
fetching each separately and de-duplicating by flight id. Useful if you ever
want a country-sized view instead of the ~25 nm circle the web app shows.

Bounds are "north,south,west,east" in degrees.

Run:  .venv/bin/python experiments/flight_track_alt.py
"""
from FlightRadarAPI import FlightRadar24API

fr_api = FlightRadar24API()

# 1. Maximize limits and enable all tracking sources (ADS-B, MLAT, Satellite, Ground)
config = fr_api.get_flight_tracker_config()
config.limit = 5000
config.adsb = 1
config.mlat = 1
config.satellite = 1
config.gnd = 1
config.air = 1
fr_api.set_flight_tracker_config(config)

# 2. Split Saudi Arabia into 4 smaller quadrants to avoid hitting the 1,500-flight cap
saudi_quadrants = [
    "32.16,24.00,34.57,45.00",  # Northwest (Tabuk, Madinah, Hail)
    "32.16,24.00,45.00,55.67",  # Northeast (Riyadh, Dammam, Qassim)
    "24.00,16.37,34.57,45.00",  # Southwest (Jeddah, Makkah, Abha, Jazan)
    "24.00,16.37,45.00,55.67",  # Southeast (Empty Quarter / Southern border)
]

# 3. Fetch flights per quadrant and deduplicate using flight.id
unique_flights = {}
for bounds in saudi_quadrants:
    for flight in fr_api.get_flights(bounds=bounds):
        unique_flights[flight.id] = flight

all_saudi_flights = list(unique_flights.values())
print(f"Total unique flights found: {len(all_saudi_flights)}")

for f in all_saudi_flights:
	print(f"{f.callsign} | {f.origin_airport_iata} -> {f.destination_airport_iata} | Alt: {f.altitude}ft")

# Filter specifically for Saudia (ICAO code: SVA)
# saudia_flights = [f for f in all_saudi_flights if f.airline_icao == "SVA"]
# print(f"Saudia (SV / SVA) flights found: {len(saudia_flights)}")

# for f in saudia_flights:
#     print(f"{f.callsign} | {f.origin_airport_iata} -> {f.destination_airport_iata} | Alt: {f.altitude}ft")

