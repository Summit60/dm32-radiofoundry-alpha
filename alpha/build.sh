#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Summit Radio Designs
set -euo pipefail
cd "$(dirname "$0")/.."
mode=${1:?Choose p25, repeater, or both}
board_profile=${2:?Choose full or v7}
case "$mode" in
    p25) nearby=n; trunk=y; phase2=y ;;
    repeater) nearby=y; trunk=n; phase2=n ;;
    both) nearby=y; trunk=y; phase2=y ;;
    *) exit 2 ;;
esac
case "$board_profile" in full|v7) ;; *) exit 2 ;; esac
mapfile -t flags < <(tr -d '\r' < "alpha/profile15-$board_profile.args" |
    grep '^CONFIG_' | grep -vE '^CONFIG_(NEARBY|P25_TRUNK|P25_PHASE2|DEBUG_MEM|DIAG)=')
flags+=("CONFIG_NEARBY=$nearby" "CONFIG_P25_TRUNK=$trunk" "CONFIG_P25_PHASE2=$phase2" "CONFIG_DEBUG_MEM=n" "CONFIG_DIAG=n")
out="build/alpha-$mode-$board_profile"
make -s -j"${JOBS:-4}" BOARD=dm32 BUILD="$out" "${flags[@]}" all size
make BOARD=dm32 BUILD="$out" "${flags[@]}" stack-check
