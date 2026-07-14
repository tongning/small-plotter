# Small Plotter

A server-free drawing page for a pen plotter running RepRapFirmware / Duet Web Control.

## Use

1. Open `index.html` directly in a modern desktop browser.
2. Enter the board endpoint, for example `http://192.168.1.42/rr_upload`.
3. Set the physical drawing area to a safe rectangle within the machine's X/Y travel.
4. Draw, then click **Draw**. The job is uploaded as `0:/gcodes/<file>.gcode` and starts immediately when **Start after upload** is enabled.

The app keeps its artwork only in the browser; there is no server or build step.

## Generated G-code

Each stroke is sent as:

```gcode
G0 X… Y… F…
M280 P0 S115
G4 P25
G1 X… Y… F…
M280 P0 S95
G4 P25
```

Every job begins with the requested pen-up sequence and ends with the requested park/home/disable sequence:

```gcode
M280 P0 S95
G4 P60
...
M280 P0 S50
G4 P40
G28
M84
```

`rr_upload` receives a raw POST body, not multipart form data. Uploads include a CRC32, wait for the firmware's upload-status response, and verify the saved byte count with `rr_fileinfo` before `M32` is sent. The app warms the Duet HTTP connection with `GET rr_upload` before each upload to avoid stale keep-alive resets seen in Firefox (`rr_connect` is used only when a password is entered). Upload POSTs use one controlled recovery attempt with the same filename and CRC; the start command is never retried because doing so could restart a running plot.

For full upload confirmation, serve this page over HTTP and allow its origin in RepRapFirmware with `M586`. When opened directly as a `file://` page without CORS permission, browser security makes Duet responses opaque. In that mode the app serializes the upload-status and file-info requests and waits for an SD-card completion barrier before starting, but it cannot display the returned JSON. Use Duet Web Control to monitor or stop the running job.

The admin-locked log panel records request IDs, browser information, transport mode, timings, upload byte counts and CRC, verification results, retries, and the exact point at which `M32` is dispatched. Passwords and G-code query contents are redacted.

Before running a new plot, make sure the plotted area, pen settings, homing configuration, and feed rates are safe for the specific machine.
