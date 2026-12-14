#!/usr/bin/env bash
# Download the OpenStreetMap extracts that scripts/build_airport.py reads (data/osm/*.osm).
# Nine 0.025° tiles around Kolkata airport, from the OSM editing API (ODbL).
# Be gentle with the API: one request at a time, with a pause between them.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p data/osm

i=0
for lon in 88.415 88.440 88.465; do
	for lat in 22.625 22.650 22.675; do
		i=$((i + 1))
		lon2=$(echo "$lon + 0.025" | bc)
		lat2=$(echo "$lat + 0.025" | bc)
		out="data/osm/t$i.osm"
		echo "tile $i: $lat,$lon → $out"
		curl -sfL -A "tinyccu-build" -o "$out" \
			"https://api.openstreetmap.org/api/0.6/map?bbox=$lon,$lat,$lon2,$lat2"
		sleep 2
	done
done
echo "done: $(ls data/osm/*.osm | wc -l | tr -d ' ') tiles"
