#!/usr/bin/env bash
# ffmpeg fake: copia a entrada (-i <in>) para o último arg (saída).
in=""; out=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-i" ]; then in="$2"; fi
  out="$1"
  shift
done
if [ -z "$in" ] || [ -z "$out" ]; then
  echo "fake-ffmpeg: argumentos inválidos" >&2
  exit 2
fi
cp "$in" "$out"
