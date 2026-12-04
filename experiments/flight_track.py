"""
flight_track.py - standalone experiment (NOT used by the web app).

Prints every flight FlightRadar24 knows inside one bounding box (Saudi Arabia)
to the terminal. Handy for checking that the FlightRadarAPI package works and
for seeing what raw data looks like. The output of one run is saved in
results.txt. The web app uses flight_bridge.py instead.

Run:  .venv/bin/python experiments/flight_track.py
"""
from FlightRadarAPI import FlightRadar24API
fr_api = FlightRadar24API()

saudi_arabia_bounds = "32.16,16.37,34.57,55.67"

# Pass the bounds into get_flights()
flights = fr_api.get_flights(bounds=saudi_arabia_bounds)

print(f"Found {len(flights)} flights in Saudi Arabia:")
for f in flights:
    print(f"{f.callsign} | {f.origin_airport_iata} -> {f.destination_airport_iata} | Alt: {f.altitude}ft")
