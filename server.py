#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
ESP32 MPU6050 -> 3D 飞船 数据桥
功能：读 COM4 串口数据，用一个本地 HTTP 服务送给浏览器网页（http://localhost:8765）
"""

import json
import os
import threading
import time
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler

import serial

PORT = 8765
SERIAL_PORT = 'COM4'
BAUD = 115200
BASE = os.path.dirname(os.path.abspath(__file__))

state = {
    "ok": False, "msg": "starting",
    "ax": 0.0, "ay": 0.0, "az": 1.0,
    "gx": 0.0, "gy": 0.0, "gz": 0.0,
    "pitch": 0.0, "roll": 0.0,
}
lock = threading.Lock()


def serial_thread():
    """后台读串口，解析 'ax ay az | gx gy gz | pitch roll' 这种行"""
    while True:
        try:
            ser = serial.Serial(SERIAL_PORT, BAUD, timeout=1)
            ser.reset_input_buffer()
            with lock:
                state["msg"] = "connected"
            while True:
                line = ser.readline()
                if not line:
                    continue
                s = line.decode('utf-8', 'replace').strip()
                parts = s.replace('|', ' ').split()
                if len(parts) != 8:
                    continue
                try:
                    v = [float(x) for x in parts]
                except ValueError:
                    continue
                with lock:
                    state.update(
                        ax=v[1 - 1], ay=v[1], az=v[2],
                        gx=v[3], gy=v[4], gz=v[5],
                        pitch=v[6], roll=v[7],
                        ok=True, msg="connected",
                    )
        except Exception as e:
            with lock:
                state["ok"] = False
                state["msg"] = str(e)
            time.sleep(1.0)


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=BASE, **kw)

    def do_GET(self):
        if self.path.startswith('/data'):
            with lock:
                body = json.dumps(state).encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            super().do_GET()

    def log_message(self, *a):
        pass


if __name__ == '__main__':
    threading.Thread(target=serial_thread, daemon=True).start()
    srv = ThreadingHTTPServer(('127.0.0.1', PORT), Handler)
    print(f'server started: http://localhost:{PORT}')
    srv.serve_forever()
