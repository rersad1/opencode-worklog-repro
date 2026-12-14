package demo.invoice;

/** Tax rates and per-line half-up rounding, with all monetary values in cents. */
public final class TaxPolicy {
    private static final int STANDARD_PERCENT = 20;
    private static final int REDUCED_PERCENT = 5;

    /**
     * Calculate tax for one line. Both amounts are supplied so that a policy can
     * distinguish the undiscounted amount from the amount payable before tax.
     * Rounding is performed on each line, not on an aggregate tax base.
     *
     * @param category tax category of the item
     * @param grossCents line amount before discount
     * @param netCents line amount after discount
     * @return tax in whole cents
     */
    public long taxFor(TaxCategory category, long grossCents, long netCents) {
        if (category == null || grossCents < 0 || netCents < 0 || netCents > grossCents) {
            throw new IllegalArgumentException("invalid tax arguments");
        }
        switch (category) {
            case STANDARD:
                return percentage(grossCents, STANDARD_PERCENT);
            case REDUCED:
                return percentage(netCents, REDUCED_PERCENT);
            case EXEMPT:
                return 0;
            default:
                throw new IllegalArgumentException("unknown tax category: " + category);
        }
    }

    /** Calculate a percentage with half cents rounded upward, without multiplying
     * the entire amount by the rate (which could overflow for large amounts). */
    private long percentage(long cents, int rate) {
        long whole = Math.multiplyExact(cents / 100, rate);
        long fraction = ((cents % 100) * rate + 50) / 100;
        return Math.addExact(whole, fraction);
    }
}
