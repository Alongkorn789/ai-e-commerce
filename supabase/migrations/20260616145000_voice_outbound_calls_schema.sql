-- Add customer_phone column to conversations table
alter table public.conversations 
add column if not exists customer_phone text;

-- Create outbound_calls table
create table if not exists public.outbound_calls (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  call_sid text not null,
  status text not null,
  recording_url text,
  summary text,
  extracted_data jsonb,
  created_at timestamptz not null default now()
);

-- Enable Row Level Security (RLS)
alter table public.outbound_calls enable row level security;

-- Create RLS policies matching the application permissions structure
create policy "own outbound_calls" on public.outbound_calls 
  for all 
  using (auth.uid() = user_id) 
  with check (auth.uid() = user_id);
