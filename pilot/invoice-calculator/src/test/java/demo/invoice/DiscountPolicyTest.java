package demo.invoice;

import org.junit.Test;
import static org.junit.Assert.*;

public class DiscountPolicyTest {
    private final DiscountPolicy policy = new DiscountPolicy();

    @Test public void thresholdAndHalfUpRounding() {
        assertEquals(0, policy.discountFor(9999, 9999));
        assertEquals(1000, policy.discountFor(10000, 10000));
        assertEquals(1, policy.discountFor(5, 10000));
        assertEquals(0, policy.discountFor(4, 10000));
    }

    @Test(expected = IllegalArgumentException.class)
    public void rejectsLineLargerThanSubtotal() { policy.discountFor(2, 1); }
}
