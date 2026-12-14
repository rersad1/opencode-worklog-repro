package demo.invoice;

import org.junit.Test;
import static org.junit.Assert.*;

public class TaxPolicyTest {
    private final TaxPolicy policy = new TaxPolicy();

    @Test public void ratesAndRounding() {
        assertEquals(2000, policy.taxFor(TaxCategory.STANDARD, 9999, 9999));
        assertEquals(1, policy.taxFor(TaxCategory.REDUCED, 10, 10));
        assertEquals(0, policy.taxFor(TaxCategory.REDUCED, 9, 9));
        assertEquals(0, policy.taxFor(TaxCategory.EXEMPT, 100, 90));
    }

    @Test(expected = IllegalArgumentException.class)
    public void rejectsNegativeNet() { policy.taxFor(TaxCategory.REDUCED, 1, -1); }

    @Test(expected = IllegalArgumentException.class)
    public void rejectsMissingCategory() { policy.taxFor(null, 1, 1); }
}
