package demo.invoice;

/** Applies the invoice-wide threshold to each line, rounding each discount separately. */
public final class DiscountPolicy {
    private static final long THRESHOLD_CENTS = 10000L;

    public long discountFor(long grossCents, long subtotalCents) {
        if (grossCents < 0 || subtotalCents < 0 || grossCents > subtotalCents) {
            throw new IllegalArgumentException("invalid amounts");
        }
        if (subtotalCents < THRESHOLD_CENTS) {
            return 0;
        }
        // Divide first so that even a large valid amount does not overflow.
        return grossCents / 10 + (grossCents % 10 >= 5 ? 1 : 0);
    }
}
