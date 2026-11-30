# Team 973 Battery Charging Monitor

## Raspberry Pi Application Interface & Integration Specification

**Document purpose:** Give a coding agent enough hardware, firmware, and
protocol context to implement the Raspberry Pi application for the Team
973 12-channel FRC battery charging monitor.

**Status:** Based on the firmware and hardware design reviewed through
2026-11-29. This is an interface specification, not a substitute for the
final source code or electrical drawings. Where a detail is not fully
established, it is explicitly marked.

**Implementation:** The Pi application is **Juice** (`apps/juice`). Its
design is in `docs/design.md` and its Pi setup is in `deploy/README.md`.

**Updates (2026-11-29):** These decisions replace the open items they
answer:

-   **CAN adapter:** RS485/CAN HAT for Raspberry Pi, using the MCP2515
    SPI CAN controller and SN65HVD230 CAN transceiver.
-   **Linux interface:** the Linux MCP2515 SocketCAN driver (`mcp251x`),
    with the CAN interface configured for 500 kbit/s. Verify the HAT's
    SPI bus, interrupt GPIO, oscillator frequency and device-tree overlay
    during setup.
-   **Application status flags:** bits 0--3 are confirmed.
-   **Firmware version:** the current firmware version is 1.0.
-   **Current polarity:** positive current = charging; negative current
    = discharging.

------------------------------------------------------------------------

## 1. System overview

The system monitors up to 12 independent FRC battery-charging channels.
Each channel has one inline monitor PCB. A central Raspberry Pi receives
telemetry from all boards over a shared CAN bus, timestamps and stores
measurements, and presents the charging state of each battery/channel.

The batteries are nominal 12 V, 18 Ah AGM FRC robot batteries. The
competition charging-current limit is 6 A.

### Architecture

-   12 monitor PCBs, one per charger/battery channel.
-   Each board contains:
    -   STM32G0B1KBU6 microcontroller.
    -   INA745AQWRELRQ1 current/voltage/power/energy/charge/temperature
        monitor.
    -   ISO1044BD isolated CAN transceiver.
    -   TLV70433DBVRM3 3.3 V regulator.
-   Each board is inserted electrically between one charger output and
    one battery.
-   Each board measures its own channel and broadcasts telemetry over
    CAN.
-   The Raspberry Pi is the central CAN listener and application host.
-   CAN is shared by all boards; each board has a hardware-selected node
    ID.
-   The local sensor/MCU ground (`BAT_GND`) is isolated from the shared
    CAN-side ground (`CAN_GND`) by the ISO1044.
-   Board electronics are powered from the charger-positive side. The
    monitor electronics' supply current is therefore taken upstream of
    the INA745 measurement shunt and is not intended to be included in
    the reported battery current.

### Important electrical topology

-   Charger positive passes through the INA745 internal shunt to battery
    positive.
-   Charger negative and battery negative are directly common.
-   The monitor board is powered from the charger side of the shunt.
-   The local sensor/MCU domain and shared CAN domain are galvanically
    isolated.
-   The shared CAN-side supply is +5V_CAN. It is distributed to the
    isolated bus sides of the monitor boards.
-   The CAN bus is a multidrop twisted pair. Use 120-ohm termination
    only at the two physical ends of the bus.
-   The initial design does not include a dedicated CAN TVS device.
-   Do not assume that CAN_GND and BAT_GND are interchangeable.

------------------------------------------------------------------------

## 2. Hardware and firmware facts

  Item                       Value
  -------------------------- ---------------------------------------------
  MCU                        STM32G0B1KBU6
  Current/voltage monitor    INA745AQWRELRQ1
  Isolated CAN transceiver   ISO1044BD
  3.3 V regulator            TLV70433DBVRM3
  CAN peripheral             STM32 FDCAN2, configured for Classic CAN
  CAN bitrate                500 kbit/s
  FDCAN kernel clock         16 MHz
  FDCAN nominal prescaler    2
  Nominal time segment 1     13 time quanta
  Nominal time segment 2     2 time quanta
  Nominal SJW                2 time quanta
  CAN identifier type        Standard 11-bit
  CAN frame type             Classic CAN data frames
  CAN payload length         8 bytes
  I²C sensor address         7-bit address 0x40
  I²C pins                   PB6 SCL, PB7 SDA
  CAN pins                   PB0 FDCAN2_RX, PB1 FDCAN2_TX
  Address jumper inputs      PA0--PA3
  Status LED                 PA5, active high
  INA745 ALERT input         PB8; polling GPIO input in current firmware

The FDCAN nominal timing yields 500 kbit/s with an 87.5% sample point.

### Node address selection

Four address inputs provide 16 possible node IDs (0--15). The physical
installation uses 12 boards, so the expected deployed IDs are 0--11,
with no duplicate IDs.

-   PA0 is the least-significant address bit.
-   PA1 is bit 1.
-   PA2 is bit 2.
-   PA3 is the most-significant address bit.
-   Each input has a pull-up.
-   Open jumper = logic 1.
-   Jumper closed to ground = logic 0.
-   The MCU samples the address at startup. Changing jumpers while
    powered does not dynamically change the node ID; power-cycle/reset
    the board after changing an address.

The application should display node IDs 0--11 as the expected
installation range, but should be capable of decoding all IDs 0--15
because the firmware and CAN ID allocation support 16 nodes.

### Status LED

PA5 is an active-high status LED. Current firmware behavior: - Identify
command: LED blinks at approximately 250 ms intervals while identify
mode is active. - Sensor fault: LED blinks at approximately 500 ms
intervals. - Normal state: LED off. - Identify mode takes priority over
the sensor-fault indication.

Do not treat the LED as a complete indication of all faults. CAN
transmit faults, accumulator reset faults, and diagnostic flags are
reported in status telemetry but do not necessarily cause the LED to
blink.

------------------------------------------------------------------------

## 3. CAN protocol

### General framing rules

-   Classic CAN, standard 11-bit identifiers.
-   Every application frame is 8 bytes.
-   All multi-byte values are little-endian unless explicitly stated
    otherwise.
-   Telemetry is sent asynchronously by each board; the Pi does not need
    to poll to obtain regular measurements.
-   Node IDs are added to the relevant base identifier.
-   The Pi should accept frames from node IDs 0--15, while flagging
    unexpected or duplicate nodes relative to the configured 12-channel
    installation.
-   The firmware's FDCAN standard-ID filter accepts the command-ID range
    0x100--0x10F into FIFO0 and rejects other IDs from the receive path.
    Telemetry is transmitted by the boards and is not received by their
    command handler.

### CAN identifier allocation

For node ID `N` (0--15):

  Purpose                                 CAN ID Direction
  -------------------------------- ------------- --------------
  Commands                           `0x100 + N` Pi → board N
  Voltage and current                `0x200 + N` Board N → Pi
  Power and temperature              `0x220 + N` Board N → Pi
  Charge and energy accumulators     `0x240 + N` Board N → Pi
  Status and diagnostics             `0x260 + N` Board N → Pi

All ranges are non-overlapping and within the standard 11-bit CAN ID
space.

### 3.1 Voltage/current telemetry

**CAN ID:** `0x200 + node_id`

  Bytes   Type             Unit   Meaning
  ------- ---------------- ------ -------------------------
  0--1    `uint16`         mV     Bus/battery voltage
  2--3    `int16`          mA     Signed current
  4--7    Reserved, zero   ---    Reserved for future use

Decode: - `voltage_mV = uint16_le(data[0:2])` -
`current_mA = int16_le(data[2:4])`

The board-side driver measures voltage in microvolts and current in
microamps. The CAN layer converts them to millivolts and milliamps by
dividing by 1000 before transmission. Integer division truncates
sub-unit remainder.

Current is signed. Preserve the sign in storage and display; do not
silently take the absolute value. **Positive current = charging
(charger to battery); negative current = discharging.**

### 3.2 Power/temperature telemetry

**CAN ID:** `0x220 + node_id`

  Bytes   Type             Unit     Meaning
  ------- ---------------- -------- ------------------------
  0--3    `uint32`         mW       Power
  4--5    `int16`          0.1 °C   INA745 die temperature
  6--7    Reserved, zero   ---      Reserved

Decode: - `power_mW = uint32_le(data[0:4])` -
`temperature_dC = int16_le(data[4:6])` -
`temperature_C = temperature_dC / 10.0`

The temperature is the INA745's die temperature, not a direct battery
temperature measurement. Label it accordingly in the UI and logs.

### 3.3 Charge/energy accumulator telemetry

**CAN ID:** `0x240 + node_id`

  Bytes   Type       Unit   Meaning
  ------- ---------- ------ ---------------------------
  0--3    `int32`    µAh    Signed accumulated charge
  4--7    `uint32`   mWh    Accumulated energy

Decode: - `charge_uAh = int32_le(data[0:4])` -
`energy_mWh = uint32_le(data[4:8])`

The INA745 internally reports charge in signed 40-bit units and energy
in unsigned 40-bit units. The STM32 driver converts to engineering
units; the CAN layer scales charge from µC to µAh (divide by 3600) and
energy from µJ to mWh (divide by 3,600,000), then transmits the
low-width integer representation.

These are since-last-reset accumulators, not lifetime battery counters.
They are reset only by an explicit Pi command; the MCU firmware does not
automatically reset them at startup. The Pi should preserve the
accumulated values and reset history in its own records.

Because the CAN values are narrower than the INA745 internal accumulator
values, the Pi should not assume that the wire representation has the
full internal sensor range. Use the wire values as transmitted.

### 3.4 Status/diagnostic telemetry

**CAN ID:** `0x260 + node_id`

  Bytes   Type             Meaning
  ------- ---------------- -------------------------------
  0--1    `uint16`         Raw INA745 DIAG_ALRT register
  2       `uint8`          Application status bitfield
  3       `uint8`          Firmware major version
  4       `uint8`          Firmware minor version
  5--7    Reserved, zero   Reserved

Decode: - `diagnostics = uint16_le(data[0:2])` -
`application_status = data[2]` - `firmware_major = data[3]` -
`firmware_minor = data[4]`

#### INA745 diagnostic bits

The raw 16-bit diagnostic register is forwarded unchanged. Relevant
defined bits:

  ----------------------------------------------------------------------------
                   Bit                 Mask Name            Interpretation
  -------------------- -------------------- --------------- ------------------
                    11             `0x0800` ENERGYOF        Energy accumulator
                                                            overflow

                    10             `0x0400` CHARGEOF        Charge accumulator
                                                            overflow

                     9             `0x0200` MATHOF          Math/measurement
                                                            overflow

                     7             `0x0080` TMPOL           Temperature
                                                            over-limit
                                                            indication

                     6             `0x0040` CURRENTOL       Current over-limit
                                                            indication

                     5             `0x0020` CURRENTUL       Current
                                                            under-limit
                                                            indication

                     4             `0x0010` BUSOL           Bus voltage
                                                            over-limit
                                                            indication

                     3             `0x0008` BUSUL           Bus voltage
                                                            under-limit
                                                            indication

                     2             `0x0004` POL             Polarity
                                                            indication

                     1             `0x0002` CNVRF           Conversion-ready
                                                            flag; not itself a
                                                            fault

                     0             `0x0001` MEMSTAT         Trim-memory
                                                            status; 1
                                                            indicates healthy,
                                                            0 indicates
                                                            checksum error
  ----------------------------------------------------------------------------

The firmware's `INA745_DIAG_FAULT_MASK` includes ENERGYOF, CHARGEOF,
MATHOF, TMPOL, CURRENTOL, CURRENTUL, BUSOL, BUSUL, and POL. It
deliberately excludes CNVRF and MEMSTAT. MEMSTAT is handled separately:
a value of zero is a fault; a value of one is healthy.

The Pi should preserve the raw diagnostic word and decode the individual
flags for presentation. Do not interpret CNVRF being set as a fault. Do
not interpret MEMSTAT being clear as healthy.

#### Application status flags

The application status bits (bits 0--3 confirmed):

  -----------------------------------------------------------------------------------
                   Bit                 Mask Name            Meaning
  -------------------- -------------------- --------------- -------------------------
                     0               `0x01` SENSOR_FAULT    Sensor unavailable or a
                                                            sensor
                                                            read/diagnostic-related
                                                            fault is active

                     1               `0x02` DIAGNOSTIC      INA745 diagnostic fault
                                                            is present

                     2               `0x04` CAN_TX_FAULT    A telemetry frame could
                                                            not be queued for CAN
                                                            transmission

                     3               `0x08` RESET_FAULT     An accumulator reset
                                                            command failed or could
                                                            not be completed
  -----------------------------------------------------------------------------------

Bits 4--7 are currently reserved. Preserve unknown bits in stored raw
data for forward compatibility.

Bits 0--3 are confirmed for firmware 1.0, the current firmware version.
The CAN frame carries the firmware version so the Pi can identify which
firmware is running; if a later firmware changes these bits, it should
change the version.

### 3.5 Pi-to-board command frames

**CAN ID:** `0x100 + destination_node_id`

All command frames: - Standard 11-bit CAN data frame. - DLC = 8. - Byte
0 is the opcode. - Bytes 4--7 must contain the ASCII signature `973!`,
hexadecimal `39 37 33 21`. - Bytes 1--3 contain command parameters or
reserved bytes. - The firmware checks the destination node ID and
signature before accepting a command. - A command is placed into a small
application command queue (capacity 4). The Pi should not flood
commands.

  ----------------------------------------------------------------------------
                 Opcode Name                 Parameter bytes  Meaning
  --------------------- -------------------- ---------------- ----------------
                 `0x01` RESET_ACCUMULATORS   Bytes 1--3       Reset INA745
                                             reserved; send   charge and
                                             zero             energy
                                                              accumulators

                 `0x02` IDENTIFY             Bytes 1--2:      Blink the
                                             `uint16`         selected board's
                                             duration in ms,  LED
                                             little-endian;   
                                             byte 3 reserved  

                 `0x03` SET_SAMPLE_PERIOD    Bytes 1--2:      Change
                                             `uint16` period  instantaneous
                                             in ms,           measurement
                                             little-endian;   telemetry
                                             byte 3 reserved  interval
  ----------------------------------------------------------------------------

#### Reset accumulators command

Payload: - Byte 0 = `0x01` - Bytes 1--3 = zero - Bytes 4--7 =
`39 37 33 21`

This resets the INA745 ENERGY and CHARGE accumulators. It does not reset
the MCU or sensor configuration. The firmware does not reset
accumulators automatically at startup.

The Pi should make this an explicit operator action, ideally with
confirmation. Record a timestamped reset event in the database
before/when issuing the command. There is no dedicated command
acknowledgment frame in the current protocol. The Pi can observe
subsequent accumulator values approaching zero and monitor the
RESET_FAULT status bit, but should not assume a command was successful
merely because it transmitted the CAN frame.

#### Identify command

Payload: - Byte 0 = `0x02` - Bytes 1--2 = duration in milliseconds,
unsigned little-endian. - Byte 3 = zero. - Bytes 4--7 = signature.

Firmware behavior: - A duration of zero requests the default 5000 ms. -
Durations are capped at 30000 ms. - LED blink interval is approximately
250 ms. - Identify mode takes priority over the normal sensor-fault LED
indication.

Use this command to map a displayed channel/node to the physical board.
Send it to one node at a time.

#### Set sample period command

Payload: - Byte 0 = `0x03` - Bytes 1--2 = requested period in
milliseconds, unsigned little-endian. - Byte 3 = zero. - Bytes 4--7 =
signature.

Firmware range: - Minimum: 100 ms (10 Hz). - Default: 100 ms (10 Hz). -
Maximum: 10000 ms (0.1 Hz). - The application enforces the supported
range.

The setting controls the cadence of voltage/current and
power/temperature telemetry. Accumulator and status telemetry remain on
their separate approximately 1000 ms schedules.

There is no explicit command acknowledgment or sample-period readback in
the current protocol. The Pi should track the requested setting locally
and verify behavior by observing the interval between telemetry frames.
If an out-of-range value is sent, do not rely on a particular error
response; send a valid value.

### 3.6 No current command acknowledgment

The current firmware does not define a command ACK/response message. The
Pi must not wait for a nonexistent ACK frame.

Recommended handling: - For IDENTIFY, visually confirm the selected
board's LED. - For SET_SAMPLE_PERIOD, compare observed telemetry cadence
against the requested cadence. - For RESET_ACCUMULATORS, record the
request, inspect RESET_FAULT status, and observe the accumulator values
after the command. - Use timeouts and UI states such as "command sent /
awaiting observed effect," not "command succeeded" immediately after the
CAN write.

------------------------------------------------------------------------

## 4. Telemetry timing and expected traffic

Current application scheduling:

  Data                          Nominal cadence Configurable?
  -------------------- ------------------------ -------------------------
  Voltage/current        100 ms default (10 Hz) Yes, 100--10000 ms
  Power/temperature      100 ms default (10 Hz) Yes, same sample period
  Charge/energy                  1000 ms (1 Hz) No
  Status/diagnostics             1000 ms (1 Hz) No

The STM32 application uses a non-blocking `HAL_GetTick()`-based
scheduler and processes CAN receive commands in its main update loop.

The board may send the first scheduled measurement/accumulator/status
data promptly after initialization because schedule timestamps are
initialized to make the first update due.

### Approximate bus load

At default settings, each board sends: - 10 voltage/current frames per
second. - 10 power/temperature frames per second. - 1 charge/energy
frame per second. - 1 status frame per second.

For 12 boards, that is approximately 264 telemetry frames/second,
excluding retransmissions and any future protocol additions. At 500
kbit/s this is a modest Classic CAN load. The Pi should nevertheless
monitor receive errors, bus-off state, and actual frame rates.

When estimating channel health, account for the 1 Hz cadence of
accumulator and status frames; their absence should not be judged using
the 100 ms measurement timeout.

------------------------------------------------------------------------

## 5. Raspberry Pi application: recommended responsibilities

The Pi application should be designed as a persistent CAN
data-collection service with a user-facing dashboard. Keep CAN
acquisition, decoding, storage, application logic, and UI separate so
the data path continues if the UI is restarted.

### 5.1 CAN interface and transport

Recommended Linux approach: - Use SocketCAN. - Configure the CAN
adapter/interface for 500000 bit/s. - Adapter: the RS485/CAN HAT for
Raspberry Pi (MCP2515 SPI CAN controller, SN65HVD230 transceiver), on
the Linux MCP2515 SocketCAN driver. - Use a raw CAN
socket (or a well-maintained SocketCAN library) to receive and transmit
frames. - Keep the CAN interface in a dedicated service/module, separate
from UI code. - On startup, verify the interface exists, is up, and is
configured for 500 kbit/s. - Detect and report interface-down, bus-off,
receive error, and transmit failure conditions. - Do not silently
discard malformed frames; count and log them with enough metadata to
diagnose wiring or protocol problems.

The HAT's SPI bus, interrupt GPIO, oscillator frequency and device-tree
overlay must be verified on the actual board (HAT revisions differ, for
example in crystal frequency). Juice documents the setup in
`deploy/README.md` and checks the driver, bitrate and controller clock
at runtime.

### 5.2 Node discovery and channel configuration

There is no separate discovery protocol. Boards identify themselves by
periodically transmitting telemetry using their node-specific CAN IDs.

Suggested startup behavior: 1. Start the CAN listener. 2. Mark all
expected node IDs as "not yet seen." 3. On any valid telemetry frame,
mark that node as seen and record its first-seen time. 4. Wait through a
configurable discovery window long enough to receive at least one 1 Hz
status frame (for example, 3--5 seconds). 5. Display missing expected
nodes distinctly from nodes that have never been configured. 6. Detect
duplicate physical node IDs indirectly as a system-level problem: two
boards with the same ID will transmit the same identifiers and cannot be
reliably distinguished by the Pi. Provide a commissioning procedure that
uses IDENTIFY to verify one physical board per assigned ID.

For the 12-channel installation, configure expected node IDs and
associate each ID with a human-readable channel label (for example,
charger slot/channel number). Do not hardcode the assumption that node
ID equals a particular physical charger position unless the installation
configuration explicitly says so.

### 5.3 Channel state model

Maintain per-node state, including: - Configured/expected node ID and
channel label. - Last-seen timestamp for each message class. - Latest
voltage, current, power, and INA745 die temperature. - Latest charge and
energy accumulators. - Latest raw diagnostic register and decoded
diagnostic flags. - Latest application status byte and decoded status
flags. - Firmware major/minor version. - Requested sample period, if set
by the Pi. - Last command sent, send timestamp, and observed
outcome/state. - Communication health and sensor health as separate
concepts.

Do not collapse all failures into one "offline" state. At minimum
distinguish: - No telemetry received / node missing. - Node is
communicating, but sensor reports a fault. - Node is communicating, but
one telemetry message class is stale. - CAN interface or bus failure on
the Pi. - Application-level CAN transmit fault reported by a board.

### 5.4 Timeouts and stale-data logic

Use per-message-class timeouts because message cadences differ: -
Voltage/current and power/temperature: nominally 100 ms by default, but
configurable up to 10000 ms. - Charge/energy and status: nominally 1000
ms.

A practical default stale threshold should allow scheduling jitter and
missed frames. For example: - Fast telemetry stale threshold: at least
3--5 times the configured sample period. - Slow telemetry stale
threshold: several seconds, e.g. 3--5 seconds.

These are application policy recommendations, not firmware protocol
constants. Make thresholds configurable.

Keep the last valid value but visually mark it stale. Never replace
missing telemetry with zero; zero is a valid measurement.

### 5.5 Storage and logging

Persist raw and decoded data. A local SQLite database is a reasonable
starting point for a single-Pi installation; use a schema that can be
migrated and export data to CSV for analysis.

Recommended records:

**Telemetry samples** - Receive timestamp in UTC (and optionally local
display time). - Node ID. - CAN ID and raw 8-byte payload. - Message
type. - Decoded values and engineering units. - Firmware version when
known. - Validity/quality flags.

**Status snapshots** - Timestamp. - Node ID. - Raw diagnostic word. -
Decoded INA745 diagnostic flags. - Application status byte and decoded
flags. - Firmware version.

**Command/event log** - Timestamp. - Node ID or broadcast/system
target. - Command opcode and parameters. - Operator/user identity if the
application has user accounts. - Reason/context (especially for
accumulator resets). - Send result and observed outcome, if available.

**System events** - CAN interface state transitions. - Bus-off/recovery
events. - Node first-seen/last-seen transitions. - Malformed/unknown
frames. - Duplicate-ID suspicion or unexpected node IDs. - Application
startup/shutdown and software version.

Use UTC timestamps for stored records. Convert to local time only for
display. Preserve raw payloads so future decoder updates can reinterpret
historical data.

### 5.6 Dashboard and operator workflow

A useful primary view is a 12-channel grid. Each channel should show: -
Channel label and node ID. - Online/stale/offline communication state. -
Voltage. - Signed current, with charging (positive) / discharging (negative)
direction clearly indicated. - Power. -
INA745 die temperature (clearly labeled as sensor temperature, not
battery temperature). - Accumulated charge and energy since last
reset. - Sensor/application fault indicators. - Firmware version. - Last
update time.

Useful additional views: - Per-channel time-series plots for voltage,
current, power, and temperature. - Charge/energy accumulation over a
charging session. - Multi-channel comparison. - Diagnostic/status detail
view with raw bits and human-readable descriptions. - CAN/system health
view. - Historical session search and CSV export.

Avoid presenting the charge/energy accumulators as battery
state-of-charge or remaining capacity. They are integrated measurements
since the last explicit accumulator reset and are not a calibrated AGM
state-of-charge estimate.

### 5.7 Alerts and interpretation

Suggested alerts: - Expected node missing at startup. - Node becomes
stale after previously communicating. - Sensor/application fault bit
asserted. - INA745 diagnostic fault asserted. - Accumulator overflow. -
Bus voltage outside an operator-configured range. - Charging current
exceeds an operator-configured threshold. - CAN interface down or
bus-off. - Firmware version differs from the expected deployed version.

The 6 A competition charging limit is a relevant operator threshold.
Make threshold configuration explicit and avoid treating a transient
sample as conclusive without a configurable persistence/debounce policy.

Do not hardcode AGM charging voltage thresholds without an agreed
battery/charger profile. Battery voltage depends on charger stage,
temperature, and battery condition. Allow configurable thresholds and
clearly label them as operational alerts rather than definitive
battery-health diagnoses.

### 5.8 Command UI and safety

-   Require an explicit user action to reset accumulators.
-   Prefer a confirmation dialog that names the selected channel/node.
-   Log every reset request and its outcome/uncertainty.
-   Provide an Identify action for commissioning and physical channel
    mapping.
-   Provide a sample-period control with allowed values 100--10000 ms.
-   Show the requested sample period and observed effective cadence
    separately.
-   Rate-limit commands and avoid repeated command transmission loops.
-   Send commands only to a specific node ID unless a future broadcast
    command is explicitly designed.
-   Never automatically reset accumulators at Pi startup or board
    reconnection.
-   Do not infer a successful command from successful local CAN
    transmission alone.

### 5.9 Suggested software architecture

A maintainable implementation can use these logical components:

1.  **CAN transport**
    -   Owns SocketCAN socket/interface.
    -   Receives raw frames and sends command frames.
    -   Reports interface and transport errors.
2.  **Protocol decoder/encoder**
    -   Pure functions for parsing each telemetry ID and encoding
        command payloads.
    -   Validates standard ID, DLC=8, known ID ranges, node range, and
        payload constraints.
    -   Unit-tested independently of hardware.
3.  **Node manager**
    -   Maintains expected node configuration and per-node state.
    -   Tracks last-seen times and stale status.
    -   Decodes diagnostics and application status.
4.  **Persistence**
    -   Stores raw frames, decoded samples, status, commands, and system
        events.
    -   Provides query/export functions.
5.  **Application/service API**
    -   Exposes current channel state and historical data to the UI.
    -   Provides controlled command methods.
6.  **UI**
    -   Dashboard, plots, configuration, commissioning, alerts, and
        export.
    -   Does not own the CAN socket or implement protocol parsing
        itself.
7.  **Diagnostics/health**
    -   Tracks Pi-side CAN errors, frame counts, malformed frames, and
        software health.

Use asynchronous or threaded I/O so the receive loop never blocks on
database writes, chart rendering, or UI operations. A bounded queue
between CAN reception and downstream processing is appropriate; expose
dropped-frame counters if the queue ever overflows.

------------------------------------------------------------------------

## 6. Firmware behavior relevant to the Pi

### Startup

-   MCU initializes GPIO, FDCAN2, and I²C1.
-   FDCAN standard filter accepts command IDs 0x100--0x10F into FIFO0
    and rejects other IDs/remote frames.
-   CAN is started after filter setup.
-   The application reads the address jumpers and initializes its CAN
    node ID.
-   The application initializes the INA745 and verifies manufacturer ID
    `0x5449`.
-   The INA745 is configured for continuous conversion during
    initialization.
-   The MCU does not automatically reset charge/energy accumulators.
-   The first scheduled telemetry operations are made due promptly after
    application initialization.

If the INA745 cannot be initialized or its manufacturer ID does not
match, the application reports a sensor fault and cannot provide valid
measurements.

### Runtime loop

-   Polls/processes CAN receive messages.
-   Processes queued commands.
-   Schedules instantaneous measurements.
-   Schedules accumulator reads.
-   Schedules status/diagnostic reads.
-   Updates LED behavior.

The firmware is polling-based for the application protocol; do not
expect a CAN interrupt-driven command response.

### Sensor measurement details

INA745 register scales used by the STM32 driver:

  -----------------------------------------------------------------------
  Measurement             Raw format              Conversion
  ----------------------- ----------------------- -----------------------
  Bus voltage             16-bit unsigned         raw × 3125 µV

  Current                 16-bit signed           raw × 1200 µA

  Power                   24-bit unsigned         raw × 240 µW

  Energy                  40-bit unsigned         raw × 3840 µJ

  Charge                  40-bit signed, two's    raw × 75 µC
                          complement              

  Die temperature         signed 12-bit value in  raw × 125 m°C
                          upper 12 bits of        
                          register                
  -----------------------------------------------------------------------

The driver reads instantaneous voltage/current/power/temperature
separately from charge/energy. `INA745_ReadMeasurements()` publishes the
four instantaneous fields only after all four reads succeed and does not
overwrite accumulator fields.

------------------------------------------------------------------------

## 7. Commissioning and validation checklist

The Pi application should include or support a commissioning workflow.
Before relying on data operationally:

### Electrical and CAN bring-up

-   Verify CAN adapter and interface are recognized by Linux.
-   Configure 500 kbit/s.
-   Verify correct CAN_H/CAN_L polarity and shared bus wiring.
-   Verify exactly two 120-ohm terminators at the two physical bus ends
    (approximately 60 ohms measured across CAN_H and CAN_L with power
    removed, assuming both terminators are connected).
-   Verify the shared +5V_CAN supply remains within the transceiver's
    allowed range at the farthest board under load.
-   Verify all boards share the intended CAN-side reference and that
    isolation between CAN_GND and BAT_GND is maintained.

### Node commissioning

-   Power one board at a time initially.
-   Confirm its node ID from the telemetry CAN IDs.
-   Use IDENTIFY to verify the physical board.
-   Record the physical charger slot ↔ node ID mapping.
-   Confirm no duplicate IDs before connecting all boards.
-   Confirm all 12 expected nodes appear after full-system startup.

### Measurement validation

-   Compare voltage readings against a trusted DMM.
-   Compare current readings against a trusted current measurement at
    several points, including zero and representative charging current.
-   Confirm each board reads positive current while charging, as the
    convention requires (a board that reads negative is wired or
    assembled backwards).
-   Compare reported power against voltage × current, accounting for
    sign and integer quantization.
-   Confirm die temperature is plausible and label it correctly.
-   Verify charge and energy increase in the expected direction during
    charging.
-   Verify reset command behavior and confirm accumulators reset only
    when explicitly commanded.
-   Verify sample-period changes by measuring actual frame cadence.
-   Confirm status and diagnostic decoding against induced or known
    conditions where safe.

### Application validation

-   Test missing node and stale-data behavior.
-   Test CAN interface disconnect/reconnect and bus-off reporting.
-   Test malformed frames, unknown IDs, and unexpected node IDs.
-   Test duplicate node-ID commissioning detection.
-   Verify database persistence across Pi application restart.
-   Verify timestamps are UTC and exports preserve units/sign.
-   Verify the UI never displays stale values as current or missing data
    as zero.
-   Verify accumulator resets and all operator commands are logged.

------------------------------------------------------------------------

## 8. Protocol implementation reference

### Little-endian helper semantics

For a byte array `d`:

``` python
voltage_mV = int.from_bytes(d[0:2], byteorder="little", signed=False)
current_mA = int.from_bytes(d[2:4], byteorder="little", signed=True)

power_mW = int.from_bytes(d[0:4], byteorder="little", signed=False)
temperature_dC = int.from_bytes(d[4:6], byteorder="little", signed=True)

charge_uAh = int.from_bytes(d[0:4], byteorder="little", signed=True)
energy_mWh = int.from_bytes(d[4:8], byteorder="little", signed=False)

diagnostics = int.from_bytes(d[0:2], byteorder="little", signed=False)
```

### Command payload examples

``` python
SIGNATURE = bytes((0x39, 0x37, 0x33, 0x21))

def command_payload(opcode: int, parameter: int = 0) -> bytes:
    # Parameter is a 16-bit unsigned little-endian value in bytes 1–2.
    return bytes((opcode, parameter & 0xFF, (parameter >> 8) & 0xFF, 0)) + SIGNATURE

# Reset accumulators on node 3:
reset_id = 0x100 + 3
reset_data = command_payload(0x01, 0)

# Identify node 3 for 5 seconds:
identify_id = 0x100 + 3
identify_data = command_payload(0x02, 5000)

# Set node 3 sample period to 250 ms:
sample_id = 0x100 + 3
sample_data = command_payload(0x03, 250)
```

Use the exact 8-byte payload and standard CAN ID. The example is
illustrative; the application should validate node ID and parameter
range before transmission.

------------------------------------------------------------------------

## 9. Known limitations and items to verify against the production source

1.  **Application status flags:** Resolved: bits 0--3 in Section 3.4
    are confirmed.
2.  **Firmware version:** Resolved: the current firmware version is
    1.0. The Pi still displays the received values rather than assuming
    a version, and alerts when a board reports a different one.
3.  **Command acknowledgment:** No explicit ACK is defined. The Pi must
    infer effects from telemetry/status or visual identify behavior.
4.  **Current polarity:** Resolved: positive = charging, negative =
    discharging.
5.  **CAN adapter and Pi platform:** Resolved for the adapter: the
    RS485/CAN HAT (MCP2515 + SN65HVD230) on the Linux `mcp251x`
    SocketCAN driver at 500 kbit/s. Its SPI, interrupt GPIO, oscillator
    and overlay are verified at setup. The exact Pi model and OS are
    whatever the team runs; Juice's setup assumes Raspberry Pi OS.
6.  **Channel mapping:** The mapping between node ID and physical
    charger slot is installation configuration, not encoded in
    telemetry.
7.  **Battery voltage/charge interpretation:** These measurements alone
    do not provide a validated AGM state-of-charge or battery-health
    estimate.
8.  **Hardware calibration and accuracy:** Confirm actual measurement
    accuracy on assembled boards against calibrated references; do not
    assume nominal sensor resolution equals system accuracy.
9.  **CAN bus power distribution:** Validate +5V_CAN voltage drop and
    current capacity with all 12 isolated transceiver bus sides
    connected.
10. **Physical-layer validation:** Confirm termination, cable topology,
    common-mode behavior, and noise immunity in the completed
    installation.

------------------------------------------------------------------------

## 10. Guidance to the coding agent

Implement the Pi software from the protocol tables and keep protocol
decoding deterministic and unit-tested. Do not invent additional CAN
messages, acknowledgments, broadcast behavior, or status bits. Preserve
raw frames and unknown bits for forward compatibility. Treat the board's
sensor die temperature as a board/sensor diagnostic, not battery
temperature. Keep accumulator resets explicit and auditable. Separate
communication health from sensor health. Make channel mapping, stale
timeouts, and operator alert thresholds configurable.

When a detail is marked as needing verification, inspect the exact
firmware headers/source or ask the hardware/firmware owner rather than
guessing.
