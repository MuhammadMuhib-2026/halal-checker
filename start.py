"""Opens the app on your own computer: double-click this file, or run  py start.py"""
import functools
import http.server
import pathlib
import webbrowser


class Handler(http.server.SimpleHTTPRequestHandler):
    # Windows sometimes gives these files the wrong type, and then the browser refuses them.
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, ".js": "text/javascript", ".mjs": "text/javascript",
                      ".wasm": "application/wasm", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json"}

    def log_message(self, *args):
        pass


handler = functools.partial(Handler, directory=pathlib.Path(__file__).parent)
with http.server.ThreadingHTTPServer(("127.0.0.1", 8000), handler) as server:
    print("Halal Checker is running at http://localhost:8000  (close this window to stop)")
    webbrowser.open("http://localhost:8000")
    server.serve_forever()
