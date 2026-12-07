#!/usr/bin/env bash
set -eu
exec bash "$(dirname "$0")/build_and_run.sh" --docker=true "$@"
