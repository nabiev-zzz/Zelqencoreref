REVOKE ALL ON TABLE
  public.users,
  public.referral_credits,
  public.payout_requests
FROM anon, authenticated;

REVOKE ALL ON SEQUENCE
  public.referral_credits_id_seq,
  public.payout_requests_id_seq
FROM anon, authenticated;
