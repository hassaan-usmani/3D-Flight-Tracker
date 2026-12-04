#!/bin/sh
# Stand-in for the Python interpreter used by server.js during tests.
# server.js runs:  <this script> flight_bridge.py [--lat .. --lon .. | --details ID | --airport CODE
#                                                  | --departures CODE | --find-live NUMBER]
#
# Behaviour is controlled by files so a test can change it while the server
# keeps running:
#   $FAKE_MODE_FILE      contains one of: ok | fail | ratelimit
#   $FAKE_COUNT_FILE     one line is appended per invocation (the call counter)
#   $FAKE_SCENARIO_FILE  what the flight SV705 is doing (flight tracker tests):
#        none      not on the departure board
#        board     on the board, no aircraft yet (id null)
#        gate      live, parked at the gate before departure
#        enroute   airborne, cruising
#        parked    landed and parked at the destination
#        canceled  on the board, canceled
#      (missing file = none, and --details answers with the small legacy payload)

echo "$*" >> "$FAKE_COUNT_FILE"
MODE=$(cat "$FAKE_MODE_FILE" 2>/dev/null || echo ok)
SCENARIO=$(cat "$FAKE_SCENARIO_FILE" 2>/dev/null || echo none)
NOW=$(date +%s)

case "$MODE" in
  ratelimit)
    echo '{"error":"HTTPError: HTTP Error 429","rateLimited":true}' >&2
    exit 1
    ;;
  fail)
    echo '{"error":"boom","rateLimited":false}' >&2
    exit 1
    ;;
esac

JED='{"iata":"JED","icao":"OEJN","name":"Jeddah King Abdulaziz International Airport","city":"Jeddah","country":"Saudi Arabia","lat":21.67956,"lon":39.156528,"elevationFt":48,"tzOffsetSec":10800,"tzName":"Asia/Riyadh"}'
RUH_SUMMARY='{"name":"King Khalid International Airport","iata":"RUH","icao":"OERK","city":"Riyadh","country":"Saudi Arabia","lat":24.957629,"lon":46.698776,"tzOffsetSec":10800}'
JED_SUMMARY='{"name":"Jeddah King Abdulaziz International Airport","iata":"JED","icao":"OEJN","city":"Jeddah","country":"Saudi Arabia","lat":21.67956,"lon":39.156528,"tzOffsetSec":10800}'

# One row of the departure board for SV705, depending on the scenario.
board_row() {
  ID="$1"; STATUS="$2"; TYPE="$3"
  cat <<EOF
{"flightNumber":"SV705","codeshare":[],"id":$ID,"callsign":null,"statusText":"$STATUS","statusType":"$TYPE","live":false,"scheduledDeparture":$((NOW + 600)),"estimatedDeparture":$((NOW + 600)),"realDeparture":null,"scheduledArrival":$((NOW + 600 + 6000)),"destination":$RUH_SUMMARY,"aircraft":{"code":"A320","model":"Airbus A320-214","registration":"HZ-ASA"},"airline":"Saudia"}
EOF
}

case "$*" in
  *--airport\ NOPE*|*--departures\ NOPE*)
    echo '{"error":"AirportNotFoundError: no such airport","rateLimited":false,"notFound":true}' >&2
    exit 1
    ;;
  *--airport*)
    echo "$JED"
    ;;
  *--departures*)
    case "$SCENARIO" in
      none)     ROWS="" ;;
      board)    ROWS=$(board_row null "Estimated dep" estimated) ;;
      canceled) ROWS=$(board_row null "Canceled" canceled) ;;
      *)        ROWS=$(board_row '"abc123"' "Departed" departed) ;;
    esac
    echo "{\"fetchedAt\":$NOW,\"airport\":$JED,\"page\":1,\"totalPages\":1,\"flights\":[$ROWS]}"
    ;;
  *--find-live*)
    echo '{"flights":[]}'
    ;;
  *--details*)
    case "$SCENARIO" in
      gate)
        POS="{\"lat\":21.67,\"lon\":39.17,\"altFt\":0,\"speedKt\":0,\"heading\":53,\"ts\":$NOW}"
        TRAIL='{"points":1,"maxAltFt":0,"maxSpeedKt":0,"verticalSpeedFpm":null,"stoppedForSec":0,"distanceFlownNm":0}'
        TIMES="{\"scheduledDeparture\":$((NOW + 600)),\"scheduledArrival\":$((NOW + 6600)),\"realDeparture\":null,\"realArrival\":null,\"estimatedArrival\":null,\"eta\":null}"
        STATUS="Scheduled"; STATUS_TYPE="scheduled"; LIVE=true
        ;;
      enroute)
        POS="{\"lat\":23.3,\"lon\":42.9,\"altFt\":35000,\"speedKt\":450,\"heading\":60,\"ts\":$NOW}"
        TRAIL='{"points":120,"maxAltFt":35000,"maxSpeedKt":460,"verticalSpeedFpm":0,"stoppedForSec":0,"distanceFlownNm":180}'
        TIMES="{\"scheduledDeparture\":$((NOW - 1200)),\"scheduledArrival\":$((NOW + 2400)),\"realDeparture\":$((NOW - 1100)),\"realArrival\":null,\"estimatedArrival\":$((NOW + 2700)),\"eta\":$((NOW + 2700))}"
        STATUS="Estimated"; STATUS_TYPE="estimated"; LIVE=true
        ;;
      parked)
        POS="{\"lat\":24.9576,\"lon\":46.6988,\"altFt\":0,\"speedKt\":0,\"heading\":120,\"ts\":$((NOW - 300))}"
        TRAIL='{"points":500,"maxAltFt":35000,"maxSpeedKt":460,"verticalSpeedFpm":0,"stoppedForSec":120,"distanceFlownNm":540}'
        TIMES="{\"scheduledDeparture\":$((NOW - 7200)),\"scheduledArrival\":$((NOW - 600)),\"realDeparture\":$((NOW - 7000)),\"realArrival\":$((NOW - 500)),\"estimatedArrival\":null,\"eta\":$((NOW - 500))}"
        STATUS="Landed"; STATUS_TYPE="landed"; LIVE=false
        ;;
      *)
        echo '{"id":"abc123","status":"Estimated","aircraft":{"model":"Airbus A320"},"origin":null,"destination":null,"times":{},"photo":null}'
        exit 0
        ;;
    esac
    echo "{\"id\":\"abc123\",\"position\":$POS,\"trail\":$TRAIL,\"statusType\":\"$STATUS_TYPE\",\"flightNumber\":\"SV705\",\"callsign\":\"SVA705\",\"status\":\"$STATUS\",\"live\":$LIVE,\"aircraft\":{\"code\":\"A320\",\"model\":\"Airbus A320-214\",\"registration\":\"HZ-ASA\"},\"airline\":{\"name\":\"Saudia\",\"iata\":\"SV\",\"icao\":\"SVA\"},\"origin\":$JED_SUMMARY,\"destination\":$RUH_SUMMARY,\"times\":$TIMES,\"photo\":null}"
    ;;
  *)
    echo "{\"fetchedAt\":$NOW,\"bounds\":\"1,2,3,4\",\"aircraft\":[{\"id\":\"abc123\",\"lat\":51.5,\"lon\":-0.4,\"track\":90,\"altFt\":1000,\"groundSpeedKt\":200,\"verticalSpeedFpm\":0,\"onGround\":false,\"time\":$NOW,\"type\":\"A320\"}]}"
    ;;
esac
