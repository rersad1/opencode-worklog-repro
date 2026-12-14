package demo.invoice;

import java.util.Collections;

public final class InvoiceExample {
    public static void main(String[] args) {
        InvoiceCalculator calculator = new InvoiceCalculator(new DiscountPolicy(), new TaxPolicy());
        InvoiceSummary result = calculator.calculate(Collections.singletonList(
                new InvoiceLine("example", 1, 10000, TaxCategory.STANDARD)));
        System.out.println("Gross cents: " + result.getGrossCents());
        System.out.println("Discount cents: " + result.getDiscountCents());
        System.out.println("Tax cents: " + result.getTaxCents());
        System.out.println("Total cents: " + result.getTotalCents());
    }
}
