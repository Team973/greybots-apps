# Setting up Juice on the Raspberry Pi

Juice runs on a Raspberry Pi with the **RS485/CAN HAT** (MCP2515 SPI CAN
controller, SN65HVD230 transceiver), using Linux's `mcp251x` SocketCAN driver
at **500 kbit/s**. These steps assume Raspberry Pi OS (Bookworm or later).

## 1. Enable the HAT

The HAT's SPI bus, interrupt pin and crystal frequency all have to match the
device-tree overlay. HAT revisions differ, so **check yours**:

- **Crystal:** read the marking on the metal can next to the MCP2515. Current
  boards have a **12 MHz** crystal (`12.000`); older ones have **8 MHz**.
- **Interrupt:** the MCP2515's INT pin is wired to **GPIO 25** on this HAT.
- **SPI:** the controller is on **SPI0, chip select 0** (`spi0.0`).

Edit `/boot/firmware/config.txt` (`/boot/config.txt` on older releases) and
add, for a 12 MHz crystal:

```ini
dtparam=spi=on
dtoverlay=mcp2515-can0,oscillator=12000000,interrupt=25,spimaxfrequency=2000000
```

For an 8 MHz crystal use `oscillator=8000000`. Reboot, then check:

```bash
dmesg | grep -i -E 'mcp251|can'      # expect "MCP2515 successfully initialized"
ip -details link show can0           # can0 exists; "mcp251x" clock is half the crystal
ls -l /sys/class/net/can0/device/driver   # → .../mcp251x
```

If `can0` doesn't appear, the overlay line, SPI or interrupt pin is wrong. If
it appears but no frames arrive (or there are lots of errors), check the
oscillator value first: a wrong crystal setting gives the wrong bitrate.

## 2. Wiring and termination

- CAN_H to CAN_H and CAN_L to CAN_L on every drop; one daisy chain.
- Exactly **two** 120 Ω terminators, one at each physical end. The HAT may
  have its own 120 Ω resistor fitted: if it does, the Pi must be at one end
  of the bus. With power off you should measure about **60 Ω** between
  CAN_H and CAN_L.
- The HAT's CAN side is not isolated, so the bus reference is the Pi's
  ground. The monitor boards' ISO1044s keep each battery isolated from it.

## 3. Install

You need `uv` for your user (`curl -LsSf https://astral.sh/uv/install.sh | sh`)
and the built dashboard. Building needs Node 20; on the Pi:

```bash
git clone https://github.com/Team973/greybots-apps.git
cd greybots-apps
npm ci
npm run build:juice
```

(Or build on a laptop and copy `apps/juice/dist/` into the Pi's checkout.)

Then:

```bash
sudo apps/juice/deploy/install.sh
```

It sets up the Python environment, writes `/etc/juice/juice.toml` (only if
there isn't one), and installs two services:

- `juice-can` brings `can0` up at 500 kbit/s with `restart-ms 100`, so the
  controller recovers from bus-off by itself.
- `juice` runs the service as your user, keeping its database in
  `/var/lib/juice/`.

Open `http://<pi-name>.local:8973`. The **System** page should show
`mcp251x`, 500 kbit/s, ERROR-ACTIVE and no problems. Set
`expected_oscillator_hz` in `/etc/juice/juice.toml` to your crystal so Juice
checks it too (`sudo systemctl restart juice` after editing).

## Updating

```bash
git pull
npm ci && npm run build:juice
sudo apps/juice/deploy/install.sh
```

## Useful commands

```bash
journalctl -u juice -f                 # service log
candump can0                           # raw traffic (sudo apt install can-utils)
ip -details -statistics link show can0 # bus state, error counters, overruns
sudo systemctl restart juice-can       # bounce the interface
```

Juice has no logins: anyone who can reach the Pi on the network can send
commands. Keep it on the shop network.
