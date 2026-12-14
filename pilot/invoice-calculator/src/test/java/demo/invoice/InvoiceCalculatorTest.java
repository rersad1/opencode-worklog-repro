package demo.invoice;

import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import org.junit.Test;
import static org.junit.Assert.*;

public class InvoiceCalculatorTest {
    private final InvoiceCalculator calculator =
            new InvoiceCalculator(new DiscountPolicy(), new TaxPolicy());

    private InvoiceLine line(String code, int quantity, long price, TaxCategory category) {
        return new InvoiceLine(code, quantity, price, category);
    }

    private InvoiceSummary calculate(InvoiceLine... lines) {
        return calculator.calculate(Arrays.asList(lines));
    }

    @Test public void emptyInvoiceHasZeroTotalsAndNoDetails() {
        InvoiceSummary result = calculator.calculate(Collections.<InvoiceLine>emptyList());
        assertEquals(0, result.getGrossCents());
        assertEquals(0, result.getDiscountCents());
        assertEquals(0, result.getTaxCents());
        assertEquals(0, result.getTotalCents());
        assertTrue(result.getLines().isEmpty());
    }

    @Test public void standardRateBelowThresholdUsesFullLineAmount() {
        InvoiceSummary result = calculate(line("standard", 3, 1000, TaxCategory.STANDARD));
        assertEquals(3000, result.getGrossCents());
        assertEquals(0, result.getDiscountCents());
        assertEquals(600, result.getTaxCents());
        assertEquals(3600, result.getTotalCents());
    }

    @Test public void justBelowThresholdDoesNotDiscount() {
        InvoiceSummary result = calculate(line("near", 1, 9999, TaxCategory.STANDARD));
        assertEquals(9999, result.getGrossCents());
        assertEquals(0, result.getDiscountCents());
        assertEquals(2000, result.getTaxCents());
        assertEquals(11999, result.getTotalCents());
    }

    @Test public void reducedAndExemptLinesReceiveDiscountAtThreshold() {
        InvoiceSummary result = calculate(
                line("reduced", 2, 4000, TaxCategory.REDUCED),
                line("exempt", 1, 2000, TaxCategory.EXEMPT));
        assertEquals(10000, result.getGrossCents());
        assertEquals(1000, result.getDiscountCents());
        assertEquals(360, result.getTaxCents());
        assertEquals(9360, result.getTotalCents());
        assertEquals(7200, result.getLines().get(0).getNetCents());
    }

    @Test public void detailsPreserveInputOrderAndAllAmounts() {
        InvoiceSummary result = calculate(
                line("first", 2, 100, TaxCategory.REDUCED),
                line("second", 3, 50, TaxCategory.EXEMPT),
                line("third", 1, 120, TaxCategory.STANDARD));
        List<InvoiceSummary.LineDetail> details = result.getLines();
        assertEquals(3, details.size());
        assertEquals("first", details.get(0).getProductCode());
        assertEquals("second", details.get(1).getProductCode());
        assertEquals("third", details.get(2).getProductCode());
        assertEquals(504, result.getTotalCents());
    }

    @Test public void roundsDiscountAndReducedTaxPerLine() {
        InvoiceSummary result = calculate(
                line("small-a", 1, 5, TaxCategory.REDUCED),
                line("small-b", 1, 5, TaxCategory.REDUCED),
                line("threshold", 1, 9990, TaxCategory.EXEMPT));
        assertEquals(10000, result.getGrossCents());
        assertEquals(1001, result.getDiscountCents());
        assertEquals(1, result.getLines().get(0).getDiscountCents());
        assertEquals(1, result.getLines().get(1).getDiscountCents());
        assertEquals(0, result.getTaxCents());
        assertEquals(8999, result.getTotalCents());
    }

    @Test public void roundsTaxSeparatelyOnEachLine() {
        InvoiceSummary result = calculate(
                line("a", 1, 10, TaxCategory.REDUCED),
                line("b", 1, 10, TaxCategory.REDUCED));
        assertEquals(2, result.getTaxCents());
        assertEquals(22, result.getTotalCents());
    }

    @Test public void returnedDetailsCannotBeChanged() {
        InvoiceSummary result = calculate(line("item", 1, 50, TaxCategory.EXEMPT));
        try {
            result.getLines().clear();
            fail("details must be immutable");
        } catch (UnsupportedOperationException expected) {
            assertEquals(1, result.getLines().size());
        }
    }

    @Test(expected = IllegalArgumentException.class)
    public void rejectsNullList() { calculator.calculate(null); }

    @Test(expected = IllegalArgumentException.class)
    public void rejectsNullLine() { calculator.calculate(Arrays.asList((InvoiceLine) null)); }

    @Test(expected = ArithmeticException.class)
    public void rejectsOverflowInLineAmount() {
        calculate(line("large", 2, Long.MAX_VALUE, TaxCategory.EXEMPT));
    }
}
