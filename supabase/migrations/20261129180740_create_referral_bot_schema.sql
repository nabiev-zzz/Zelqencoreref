CREATE TABLE IF NOT EXISTS public.users (
    telegram_id BIGINT PRIMARY KEY,
    username TEXT,
    first_name TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    referred_by BIGINT REFERENCES public.users(telegram_id),
    referral_started_at TIMESTAMPTZ,
    joined_at TIMESTAMPTZ,
    balance BIGINT NOT NULL DEFAULT 0 CHECK (balance >= 0),
    referrals_count INTEGER NOT NULL DEFAULT 0 CHECK (referrals_count >= 0)
);

CREATE TABLE IF NOT EXISTS public.referral_credits (
    id BIGSERIAL PRIMARY KEY,
    inviter_id BIGINT NOT NULL REFERENCES public.users(telegram_id),
    invited_id BIGINT NOT NULL UNIQUE REFERENCES public.users(telegram_id),
    amount BIGINT NOT NULL CHECK (amount > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (inviter_id <> invited_id)
);

CREATE TABLE IF NOT EXISTS public.payout_requests (
    id BIGSERIAL PRIMARY KEY,
    user_id BIGINT NOT NULL REFERENCES public.users(telegram_id),
    amount BIGINT NOT NULL CHECK (amount > 0),
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'paid', 'rejected')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    processed_at TIMESTAMPTZ,
    processed_by BIGINT
);

CREATE INDEX IF NOT EXISTS idx_users_referred_by ON public.users(referred_by);
CREATE INDEX IF NOT EXISTS idx_referral_credits_inviter ON public.referral_credits(inviter_id);
CREATE INDEX IF NOT EXISTS idx_payout_requests_user_status ON public.payout_requests(user_id, status);

ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.referral_credits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payout_requests ENABLE ROW LEVEL SECURITY;
