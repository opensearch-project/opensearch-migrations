#!/usr/bin/env python3
"""A fake NTP server for the Kafka clock monitor test.

kind nodes share the host's kernel clock, so the test can't skew one node's clock. Instead the clock
monitor measures against this server, which reports its own time plus a configurable offset. A
server that reports a time 2 s behind makes every node look 2 s ahead.

Before each reply the server reads its mode from MODE_FILE: a number of seconds to add to the time
it reports, or "silent" to ignore requests. The test changes the mode with kubectl exec.
"""
import os
import socket
import struct
import sys
import time

MODE_FILE = os.environ.get("MODE_FILE", "/run/fake-ntp/mode")
# The pod's own IP, which its Service delivers to; loopback when run outside a pod.
BIND_ADDRESS = os.environ.get("BIND_ADDRESS") or "127.0.0.1"
PORT = int(os.environ.get("PORT", "1123"))
NTP_EPOCH_OFFSET = 2_208_988_800  # Seconds from 1900-01-01 (NTP) to 1970-01-01 (Unix).


def to_ntp(unix_seconds):
    return int(unix_seconds) + NTP_EPOCH_OFFSET, int((unix_seconds % 1) * 2**32)


def read_mode():
    try:
        with open(MODE_FILE) as mode_file:
            return mode_file.read().strip() or "0"
    except FileNotFoundError:
        return "0"


def reply(request, offset_seconds):
    received = time.time() + offset_seconds
    packet = bytearray(48)
    packet[0] = (0 << 6) | (4 << 3) | 4  # Leap 0, version 4, mode 4 (server).
    packet[1] = 2  # Stratum 2.
    packet[24:32] = request[40:48]  # Originate timestamp: the client's transmit timestamp.
    struct.pack_into("!II", packet, 32, *to_ntp(received))
    struct.pack_into("!II", packet, 40, *to_ntp(time.time() + offset_seconds))
    return bytes(packet)


def main():
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.bind((BIND_ADDRESS, PORT))
    print(f"fake NTP server listening on UDP {BIND_ADDRESS}:{PORT}, mode file {MODE_FILE}", flush=True)
    last_mode = None
    while True:
        request, client = sock.recvfrom(512)
        mode = read_mode()
        if mode != last_mode:
            print(f"mode={mode}", flush=True)
            last_mode = mode
        if mode == "silent" or len(request) < 48:
            continue
        try:
            offset = float(mode)
        except ValueError:
            continue
        sock.sendto(reply(request, offset), client)


if __name__ == "__main__":
    sys.exit(main())
