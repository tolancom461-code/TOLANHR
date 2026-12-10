-- Separate Tolan ride/gate closing times and agreed group departure times.
-- Existing games_closed values continue to represent the existing park-closing field.
-- Append enum values without changing existing records or enum ordering.
ALTER TABLE `operational_day_events`
  MODIFY COLUMN `event_type` ENUM(
    'closed',
    'reopened',
    'assignment_changed',
    'group_called',
    'emergency_called',
    'games_closed',
    'restaurants_closed',
    'rides_closed',
    'main_gate_closed',
    'group_departure_agreed'
  ) NOT NULL;
