---
title: "Wheeled vehicles (G4)"
---
# Wheeled vehicles (G4)

The vehicle is a Jolt `VehicleConstraint` attached to one dynamic body. It is
not modelled as a set of joints: Jolt's constraint owns suspension raycasts,
tire friction, engine, clutch, gearbox, differentials, anti-roll bars, and the
step-listener hook that applies them. The engine exposes a thin, engine-native
API instead of leaking Jolt types into gameplay.

## Layout and conventions

- `physics::VehicleHandle` is a separate 64-bit slot/generation handle; a
  vehicle handle can never alias a `JointHandle`.
- Wheel order is **front-left, front-right, rear-left, rear-right**. Vectors in
  `VehicleDesc` are body-local with `+Y` up and `-Z` forward, matching the
  engine convention.
- `VehicleDesc::body` must be a live `BodyHandle`. Creation is deferred to the
  next `flush_before_step()` exactly like joints, so ECS code may request a
  body and a vehicle in the same tick.
- Input (`set_vehicle_input`) is applied immediately and wakes the body.
  `get_vehicle_state` / `get_wheel_state` are read between fixed steps on the
  simulation thread.

## Physics API

```cpp
VehicleHandle create_vehicle(const VehicleDesc&);
void          destroy_vehicle(VehicleHandle);
bool          vehicle_alive(VehicleHandle) const;
u32           vehicle_count() const;

void          set_vehicle_input(VehicleHandle, const VehicleInput&);
VehicleState  get_vehicle_state(VehicleHandle) const;
bool          get_wheel_state(VehicleHandle, u32 wheel, WheelState& out) const;

u32           vehicle_slot_count() const;
VehicleHandle vehicle_handle_at(u32 slot) const;
u64           vehicle_user_data(VehicleHandle) const;
```

`default_vehicle_body()` and `default_wheeled_vehicle()` provide the 900 kg
sports-buggy starting point used by the sample and tests:

- Four driven wheels, 0.36 m radius, 2.2 Hz suspension at 0.9 damping.
- 60 degree maximum pitch/roll, front/rear anti-roll bars.
- 620 N m engine, five-speed automatic, 3.6 final drive, 18 clutch strength.
- Centre of mass lowered 0.45 m with `OffsetCenterOfMassShape`; this is the
  main rollover defence at 30 m/s.
- `grip_scale = 1.35` and the Jolt 5.x longitudinal impulse scale of 10.

Changing these numbers is expected for a different car; the impulse scale must
stay in sync with `PhysicsSettings::mNumVelocitySteps` (10 in this engine).

## ECS

`VehicleComponent` lives next to `RigidBodyComponent`:

```cpp
struct VehicleComponent {
    physics::VehicleHandle vehicle;
    Entity body;
    physics::VehicleDesc settings; // preset by default
    physics::VehicleInput input;
    physics::VehicleState state;
    physics::WheelState wheels[physics::kMaxVehicleWheels];
    u32 wheel_count;
    bool steering_assist;
    f32 steer_ramp_rate;
};
```

`PhysicsSyncSystem` creates the constraint after the rigid-body pass, forwards
`input`, refreshes `state`/`wheels` in `sync_out`, and destroys stale vehicles
when the entity or its body disappears. Wheel transforms for rendering are
derived from `VehicleComponent::settings.wheels[i].position` (body-local) and
`wheels[i].steer_angle` / `rotation_angle`.

`RigidBodyComponent::center_of_mass_offset` mirrors the physics body field so
authored vehicles can use the low centre of mass without custom code.

## Steering and driving policy

`GameWorld::tick_vehicle` implements the gameplay layer:

- Opposite throttle brakes until the car stops, then reverses.
- Steering input ramps at 5 units/s instead of snapping to lock.
- Steering lock is scaled by speed (`0.30..1.0` from 55 m/s down to 0) so full
  input does not spin the car at 30 m/s.
- The player character input is cleared while driving; the capsule stays in
  the world.

The physics layer itself is unopinionated: it forwards `forward`, `right`,
`brake`, and `hand_brake` to Jolt unchanged.

## Chase camera

`VehicleCamera.h` is pure, renderer-free math:

- Pivot sits above the car and looks ahead by up to 3 m as speed rises.
- Arm distance grows with speed (`6.4 m + 0.055 m per m/s`, capped at 10.5 m).
- Mouse look is a yaw/pitch offset; yaw eases back behind the car when the
  mouse is idle.
- `GameWorld::vehicle_camera_hit_distance` feeds the existing `SpringArm`
  obstruction clamp (Jolt raycast plus scene AABBs), ignoring both the player
  and vehicle bodies.

Pressing **V** in `whale_game` toggles between the character and the car. HUD
shows speed, km/h, gear, RPM, and wheel contact. The sample has no car asset,
so `GameWorld` appends six procedural box instances (chassis, cabin, four
wheels) before renderer initialization; they use the existing procedural box
draw path and are excluded from chase-camera obstruction tests.

## Courtyard

The sample spawns at `(-16, 0.95, 10)` facing +X, the clear east-west lane
between the statue and the crates. The courtyard is only 40 m across, so the
car reaches roughly 25 m/s before the east wall; the 30 m/s stability gate is
exercised on a 600 m straight in `test_physics_vehicle.cpp`. Full-throttle
courtyard runs still assert no rollover, ground contact, and finite transforms.

## Tests

- `tests/unit/physics/test_physics_vehicle.cpp`: settle, four-wheel contact,
  acceleration past 30 m/s on a 600 m strip, straight-line yaw stability,
  braking, steering, body-cascade destruction, invalid-body rejection.
- `tests/unit/scene/test_vehicle_sync.cpp`: ECS creation, input -> transform,
  wheel state mirror, entity destruction cleanup.
- `tests/unit/game/test_vehicle.cpp`: chase-camera math, courtyard drive,
  camera obstruction, brake-then-reverse.
