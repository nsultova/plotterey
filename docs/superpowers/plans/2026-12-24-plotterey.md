# Plotterey Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A local app that shows the table at true scale and plots exactly what it shows on an AxiDraw SE/A3.

**Architecture:** A Python server owns the plotter (position, movement, jobs) in one worker thread. The browser owns the artwork and sends strokes in machine millimetres. The server returns one planned path, which feeds both preview and plot.

**Tech Stack:** Python ≥ 3.12, `uv`, Starlette, uvicorn, websockets, pyserial, pytest, httpx; plain ES modules, tested with `node --test` and headless Chromium.

**Spec:** `docs/superpowers/specs/2026-12-24-plotterey-design.md`

**Execution:** native, on branch `build-app`. The owner approved the design and asked to start building.

## Global Constraints

- Reach 430 × 297 mm, origin Home (back left), +y towards the owner. `machine.py` rejects targets outside.
- motor1 = x + y, motor2 = x − y, 80 steps/mm, at most 24,995 steps/s per motor.
- Draw 60 mm/s, travel 200 mm/s; acceleration at most 1016 (draw) and 1524 (travel) mm/s².
- `SM` slices of 25 ms; less than 150 ms queued. Rounding error is carried.
- Servo 9855–27831 for 0–17 mm, never outside. Wait 45 ms + 2.69 ms per percent of travel.
- `EM` only to release motors and when Home is set. Firmware ≥ 2.6.2. `SP,3` only on ≥ 3.0.1.
- Listens on 127.0.0.1 only; origin and token checked. No outside requests.
- Nothing personal in git: `personal/` and built mockups stay ignored. Tests never use the owner's files.
- No code opens a real serial port in tests. Hardware stages need the owner present.

## Review Focus

- Unplugging mid-stroke: job goes to `error`, position unknown, the browser is told to lift by hand (Task 4).
- Pause pressed twice, or during a pen lift: one clean pause, nothing drawn twice (Task 4).
- A stroke with one point or repeated points (dots): a dot is drawn, no division by zero (Task 1).
- Two browser tabs open: both show the same state, and a second job is refused (Task 5).
- Strokes slightly over the reach from rounding (≤ 0.05 mm) are clamped; more is refused by name (Task 3).

---

### Task 1: Movement planning

**Files:** Create `pyproject.toml`, `plotterey/__init__.py`, `plotterey/motion.py`; Test `tests/test_motion.py`

**Interfaces — Produces:**
- `Point = tuple[float, float]`; `STEPS_PER_MM = 80`; `MAX_STEP_RATE = 24995`
- `to_steps(p: Point) -> tuple[int, int]`, `from_steps(a: int, b: int) -> Point`
- `Slice(ms: int, a: int, b: int)` frozen dataclass
- `Trajectory(path: list[Point], speed: float, accel: float)` with `.length`, `.duration`, `.at(t) -> Point`, `.distance(t) -> float`, `.speed_at(t) -> float`, `.slices(start: tuple[int, int], t0: float = 0) -> Iterator[Slice]`, `.brake(t: float) -> Trajectory` (from the point at `t`, along the path, slowing to a stop), `.rest(distance: float) -> list[Point]`
- `order_strokes(strokes: list[list[Point]], start: Point) -> list[list[Point]]`

- [ ] **Step 1: Failing tests**
  - `test_steps_round_trip`: `to_steps((10, 0)) == (800, 800)`, `to_steps((0, 10)) == (800, -800)`, and back.
  - `test_slices_end_exactly`: for 200 seeded random paths, summed slices equal `to_steps(end) - to_steps(start)`.
  - `test_limits`: for the same paths no slice exceeds `MAX_STEP_RATE` on either motor, and `speed_at` never exceeds `speed` nor changes faster than `accel` (1 % tolerance).
  - `test_corners_slow_down`: a 90° corner is passed below 20 mm/s; a straight line split into 100 points is not slowed.
  - `test_brake_stays_on_path`: braking at 20 random times ends at speed 0, and every point is within 0.01 mm of the path.
  - `test_dots`: paths of one point, or of equal points, have `duration == 0` and no slices.
  - `test_order`: nearest first, reversed when the far end is nearer; above 7,000 strokes file order is kept.
- [ ] **Step 2:** `uv run pytest tests/test_motion.py -q` fails on import.
- [ ] **Step 3: Implement.** Forward/backward pass over segment speeds; corner speed from junction deviation 0.02 mm; per-direction cap from `MAX_STEP_RATE`. Slices take the rounded absolute target minus steps already sent, so error never adds up.
- [ ] **Step 4:** Tests pass. **Step 5:** Commit.

### Task 2: Board protocol and simulated board

**Files:** Create `plotterey/ebb.py`, `plotterey/fake_ebb.py`; Test `tests/test_ebb.py`

**Interfaces — Produces:**
- `EbbError(Exception)`, `EbbLost(EbbError)`
- `Ebb(transport)` with `.command(text)`, `.query(text) -> str`, `.version -> tuple[int, int, int]`, `.close()`; transport has `write(bytes)`, `readline() -> bytes`, `close()`
- `find_port() -> str | None` (USB id 04d8:fd92), `open_port(path) -> Ebb`
- `FakeBoard(version=(2, 8, 1), realtime=False)`, a transport, with `.steps`, `.pen_up`, `.servo`, `.motors_on`, `.drawn: list[list[Point]]`, `.log: list[str]`, and switches `.unplug()`, `.cut_power()`, `.press_button()`

- [ ] **Step 1: Failing tests:** version parsed from `EBBv13_and_above EB Firmware Version 2.8.1`; `QS` reply without `OK` mixed into the next reply; an `!` reply raises `EbbError`; `unplug()` makes the next call raise `EbbLost`; `EM` zeroes the simulated counters; `SM` above 25,000 steps/s is refused by the simulated board.
- [ ] **Step 2:** Fail. **Step 3:** Implement (legacy reply syntax, 2 s timeout means lost). **Step 4:** Pass. **Step 5:** Commit.

### Task 3: Machine

**Files:** Create `plotterey/machine.py`; Test `tests/test_machine.py`

**Interfaces — Consumes:** Tasks 1, 2. **Produces:**
- `Pen(tip: float, up: float, down: float)`; `servo_value(mm: float) -> int`
- `NotHomed`, `OutOfReach(EbbError-independent Exception)`, `PowerLost`
- `Machine(ebb)` with `.homed`, `.position`, `.release()`, `.set_home()`, `.lift(pen)`, `.lower(pen)`, `.set_height(mm)`, `.run(trajectory, stop: threading.Event) -> float` (distance reached), `.go(point, stop)`, `.verify()`, `.check_power()`, `.button_pressed()`, `.emergency_lift()`
- `clamp_path(path, name) -> list[Point]`

- [ ] **Step 1: Failing tests:** `servo_value(0) == 9855`, `(17) == 27831`, −1 and 18 clamp; `go` before `set_home` raises `NotHomed`; (431, 0) raises `OutOfReach`, (430.04, 0) becomes 430; `EM` appears in the log only for `release` and `set_home`; `go` always lifts first; setting `stop` halfway ends at speed 0, `position` matches the board; `cut_power()` raises `PowerLost` and clears `homed`; `verify` fails after changing the simulated steps; `emergency_lift` uses `SP,3` on 3.0.2 and `ES` then `SP,1` on 2.8.1.
- [ ] **Step 2–5:** Fail, implement, pass, commit.

### Task 4: Jobs

**Files:** Create `plotterey/job.py`; Test `tests/test_job.py`

**Interfaces — Consumes:** Task 3. **Produces:**
- `Pass(pen: Pen, color: str, name: str, strokes: list[list[Point]])`
- `plan(passes, park, round_trip: bool) -> Plan`; `Plan.events` (`pen`, `up`, `pts`, `t0`, `t1`), `.marks`, `.total`, `.as_dict()`
- `Job(machine, plan, park)` with `.start()`, `.pause()`, `.resume()`, `.abort()`, `.set_park(point)`, `.state` in `plotting | paused | swapping | done | aborted | error`, `.snapshot() -> dict`; `dry_run(machine, outlines, park, stop)`

- [ ] **Step 1: Failing tests:** a two-pass job stops at `swapping` with the pen up at `park`; 30 seeded random pause/resume runs give the same `FakeBoard.drawn` lines (joined, within 0.02 mm) as an uninterrupted run; double `pause()` is harmless; the button pauses; `unplug()` mid-stroke gives `error` with `lift_by_hand: true`; after error, `resume()` works only when `machine.homed` is true again; `abort` ends lifted at `park`; dry run never lowers.
- [ ] **Step 2–5:** Fail, implement, pass, commit.

### Task 5: Server and storage

**Files:** Create `plotterey/server.py`, `plotterey/store.py`, `plotterey/__main__.py`; Test `tests/test_server.py`

**Interfaces — Consumes:** Task 4. **Produces:**
- `create_app(controller, token, web_dir, data_dir, personal_dir) -> Starlette`; `Controller(open_board)` runs all machine calls in one worker thread
- `GET /`, `/web/*`, `/api/signature` (404 when absent), `GET|PUT /api/project`, `POST|GET /api/photo/{sha}`
- WebSocket `/ws`: in `connect, release, home, move, height, test_pen, plan, plot, dry_run, pause, resume, abort, park`; out `{type: "state", connected, simulated, homed, position, job}` at 30 Hz while moving, `{type: "plan", ...}`, `{type: "error", text}`
- Command `plotterey [--simulate] [--port PATH] [--no-browser]`

- [ ] **Step 1: Failing tests:** wrong token or foreign `Origin` gets 403, also on the socket; a foreign `Host` gets 403; two sockets see the same state and a second `plot` gets an error; the project survives a restart and is written atomically; the signature route is 404 without the folder; a closed socket does not stop a running job.
- [ ] **Step 2–5:** Fail, implement, pass, commit.

### Task 6: Interface, split from the mockup

**Files:** Create `plotterey/web/{index.html,style.css,app.js,geometry.js,svg.js,photo.js,layers.js,pens.js,scene.js,machine-view.js,panel.js,link.js}`; Test `tests/web/geometry.test.mjs`, `tests/web/smoke.py`, `tests/web/samples/*.svg`

**Interfaces — Consumes:** Task 5 messages. **Produces:** the mockup's behaviour, with movement from the server.

- [ ] **Step 1: Failing tests:** `fromWorld(toWorld(p))` equals `p` for all turns and tilts −8…8; corners land where the spec says; smoke test against `--simulate`: import a sample, set Home, preview, plot, pause, continue, swap, finish, and compare the simulated board's lines with the strokes on screen within 0.02 mm; reload mid-plot finds the job.
- [ ] **Step 2: Move the mockup code** into the modules unchanged where possible. Remove its simulated movement, order and timeline; use the server's plan.
- [ ] **Step 3: Add** the Home step after connecting, "Hover over the corner" with a height control in 0.5 mm steps, the dry-run offer for an unaligned painting, the full-screen "Lift the pen by hand" message, a "Simulated" label, automatic saving.
- [ ] **Step 4:** Tests pass; screenshots in both themes at 1265 × 655 show no overflow. **Step 5:** Commit.

### Task 7: Signature, fonts, README

**Files:** Create `personal/signature/signature.svg` (ignored), `plotterey/web/fonts/`, `README.md`; Test `tests/test_shareable.py`

- [ ] **Step 1: Failing test:** `git ls-files` contains nothing under `personal/`, and no tracked file contains a 40-character piece of the signature's path data.
- [ ] **Step 2–5:** Prepare the signature without its black rectangle, bundle one serif and one sans font with their licences, write the README, pass, commit.

### Task 8: Whole-branch review, then hardware

- [ ] Fresh reviewer on the whole branch; fix what is real.
- [ ] Hardware stages 1–7 from the spec, one at a time, owner present and confirming each.
