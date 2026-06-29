-- Alter table orders to add shipping fields, slip image, and tracking number
alter table public.orders 
add column if not exists shipping_address text,
add column if not exists phone_number text,
add column if not exists slip_image_url text,
add column if not exists tracking_number text;