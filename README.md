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

`rr_upload` receives a raw POST body, not multipart form data. When opened directly as a `file://` page, browser CORS rules prevent reading most Duet responses. The app therefore dispatches each cross-origin request once using `no-cors`; the upload and start request are still sent, while UI status truthfully reports that the response cannot be confirmed. Use Duet Web Control to monitor or stop the running job.

Before running a new plot, make sure the plotted area, pen settings, homing configuration, and feed rates are safe for the specific machine.
