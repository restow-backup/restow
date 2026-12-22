#!/usr/bin/env python3
"""Types at the console of the test VM through the QEMU monitor (test/boot.sh).

    vmkeys.py <monitor socket> <text>

The text is typed as keys; <ret> is Enter, <wait:SECONDS> waits, <shot:FILE> saves the screen
(PPM) after a short wait.
"""
import socket, sys, time
sock, text = sys.argv[1], sys.argv[2]
NAMES = {' ': 'spc', '-': 'minus', '.': 'dot', '/': 'slash', ':': 'shift-semicolon', '_': 'shift-minus', '=': 'equal', ',': 'comma', '@': 'shift-2'}
s = socket.socket(socket.AF_UNIX); s.connect(sock); time.sleep(0.2); s.recv(65536)
def send(cmd):
    s.send((cmd + '\n').encode()); time.sleep(0.08)
    try: s.recv(65536)
    except Exception: pass
s.settimeout(0.2)
i = 0
while i < len(text):
    if text.startswith('<ret>', i): send('sendkey ret'); i += 5; continue
    if text.startswith('<shot:', i):
        j = text.index('>', i); time.sleep(1.5); send('screendump ' + text[i+6:j]); i = j + 1; continue
    if text.startswith('<wait:', i):
        j = text.index('>', i); time.sleep(float(text[i+6:j])); i = j + 1; continue
    c = text[i]
    if c.isupper(): send('sendkey shift-' + c.lower())
    elif c in NAMES: send('sendkey ' + NAMES[c])
    else: send('sendkey ' + c)
    i += 1
s.close()
