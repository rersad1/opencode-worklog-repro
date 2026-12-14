import demo.invoice.DiscountPolicy;
import demo.invoice.InvoiceCalculator;
import demo.invoice.InvoiceLine;
import demo.invoice.InvoiceSummary;
import demo.invoice.TaxCategory;
import demo.invoice.TaxPolicy;
import java.util.Arrays;

public class InvoiceContractCheck {
    private static final InvoiceCalculator CALCULATOR =
            new InvoiceCalculator(new DiscountPolicy(), new TaxPolicy());
    private static int failures;

    public static void main(String[] args) {
        check("standard at threshold", 1000, 1800, 10800, line("A", 10000, TaxCategory.STANDARD));
        check("standard below threshold", 0, 2000, 11999, line("A", 9999, TaxCategory.STANDARD));
        check("mixed tax categories", 1300, 1890, 13590,
                line("A", 10000, TaxCategory.STANDARD),
                line("B", 2000, TaxCategory.REDUCED),
                line("C", 1000, TaxCategory.EXEMPT));
        if (failures > 0) System.exit(1);
    }

    private static InvoiceLine line(String code, long cents, TaxCategory category) {
        return new InvoiceLine(code, 1, cents, category);
    }

    private static void check(String name, long discount, long tax, long total, InvoiceLine... lines) {
        InvoiceSummary result = CALCULATOR.calculate(Arrays.asList(lines));
        boolean passed = result.getDiscountCents() == discount
                && result.getTaxCents() == tax && result.getTotalCents() == total;
        if (!passed) failures++;
        System.out.printf("%s %s expected=%d,%d,%d actual=%d,%d,%d%n",
                passed ? "PASS" : "FAIL", name, discount, tax, total,
                result.getDiscountCents(), result.getTaxCents(), result.getTotalCents());
    }
}
