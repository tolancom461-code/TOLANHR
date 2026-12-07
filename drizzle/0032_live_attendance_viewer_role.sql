-- Add the live attendance viewer role without changing existing user assignments.
-- Run once on the application database before assigning the new role.
ALTER TABLE `users` MODIFY COLUMN `role` ENUM(
  'guard',
  'supervisor',
  'supervisor_tolan',
  'supervisor_malqa',
  'admin_affairs',
  'accountant',
  'operations_cost_accountant',
  'auditor',
  'finance_manager',
  'executive',
  'super_admin',
  'restaurant_operations',
  'data_entry',
  'live_attendance_viewer'
) NOT NULL DEFAULT 'guard';
