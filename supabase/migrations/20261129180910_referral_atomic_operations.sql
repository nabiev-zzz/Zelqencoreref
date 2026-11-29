CREATE OR REPLACE FUNCTION public.credit_referral(
    p_inviter_id BIGINT, p_invited_id BIGINT, p_amount BIGINT, p_joined_at TIMESTAMPTZ
) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE v_inserted_id BIGINT;
BEGIN
    IF p_inviter_id = p_invited_id OR p_amount <= 0 THEN RETURN FALSE; END IF;
    PERFORM 1 FROM public.users
    WHERE telegram_id = p_invited_id
      AND referred_by = p_inviter_id
      AND referral_started_at IS NOT NULL
      AND p_joined_at >= referral_started_at
    FOR UPDATE;
    IF NOT FOUND THEN RETURN FALSE; END IF;
    INSERT INTO public.referral_credits (inviter_id, invited_id, amount)
    VALUES (p_inviter_id, p_invited_id, p_amount)
    ON CONFLICT (invited_id) DO NOTHING
    RETURNING id INTO v_inserted_id;
    IF v_inserted_id IS NULL THEN RETURN FALSE; END IF;
    UPDATE public.users SET balance = balance + p_amount, referrals_count = referrals_count + 1
    WHERE telegram_id = p_inviter_id;
    UPDATE public.users SET joined_at = p_joined_at WHERE telegram_id = p_invited_id;
    RETURN TRUE;
END;
$$;

CREATE OR REPLACE FUNCTION public.create_payout_request(p_user_id BIGINT, p_min_amount BIGINT)
RETURNS BIGINT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE v_balance BIGINT; v_request_id BIGINT;
BEGIN
    SELECT balance INTO v_balance FROM public.users WHERE telegram_id = p_user_id FOR UPDATE;
    IF NOT FOUND OR v_balance < p_min_amount THEN RETURN 0; END IF;
    IF EXISTS (SELECT 1 FROM public.payout_requests WHERE user_id = p_user_id AND status = 'pending') THEN
        RETURN -1;
    END IF;
    INSERT INTO public.payout_requests (user_id, amount) VALUES (p_user_id, v_balance)
    RETURNING id INTO v_request_id;
    UPDATE public.users SET balance = balance - v_balance WHERE telegram_id = p_user_id;
    RETURN v_request_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.process_payout_request(p_request_id BIGINT, p_status TEXT, p_admin_id BIGINT)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE v_request public.payout_requests%ROWTYPE;
BEGIN
    IF p_status NOT IN ('paid', 'rejected') THEN RAISE EXCEPTION 'Invalid payout status'; END IF;
    SELECT * INTO v_request FROM public.payout_requests
    WHERE id = p_request_id AND status = 'pending' FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    UPDATE public.payout_requests SET status = p_status, processed_at = NOW(), processed_by = p_admin_id
    WHERE id = p_request_id;
    IF p_status = 'rejected' THEN
        UPDATE public.users SET balance = balance + v_request.amount WHERE telegram_id = v_request.user_id;
    END IF;
    RETURN jsonb_build_object('id', v_request.id, 'user_id', v_request.user_id, 'amount', v_request.amount, 'status', p_status);
END;
$$;

REVOKE ALL ON FUNCTION public.credit_referral(BIGINT, BIGINT, BIGINT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.create_payout_request(BIGINT, BIGINT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.process_payout_request(BIGINT, TEXT, BIGINT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.credit_referral(BIGINT, BIGINT, BIGINT, TIMESTAMPTZ) TO service_role;
GRANT EXECUTE ON FUNCTION public.create_payout_request(BIGINT, BIGINT) TO service_role;
GRANT EXECUTE ON FUNCTION public.process_payout_request(BIGINT, TEXT, BIGINT) TO service_role;
