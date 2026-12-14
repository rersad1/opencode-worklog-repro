package demo.invoice;

import java.util.ArrayList;
import java.util.List;

/**
 * Calculates an invoice from immutable lines. All amounts are whole cents.
 * The invoice subtotal determines eligibility for the per-line discount;
 * discount and tax are rounded independently for each line.
 */
public final class InvoiceCalculator {
    private final DiscountPolicy discountPolicy;
    private final TaxPolicy taxPolicy;

    public InvoiceCalculator(DiscountPolicy discountPolicy, TaxPolicy taxPolicy) {
        if (discountPolicy == null || taxPolicy == null) {
            throw new IllegalArgumentException("policies are required");
        }
        this.discountPolicy = discountPolicy;
        this.taxPolicy = taxPolicy;
    }

    /**
     * Returns totals and a breakdown in the same order as the supplied lines.
     * An empty invoice has no details and zero totals. A null list or a null
     * element is rejected; arithmetic overflow is reported rather than wrapped.
     */
    public InvoiceSummary calculate(List<InvoiceLine> lines) {
        List<InvoiceLine> checkedLines = validateLines(lines);
        long subtotalCents = subtotalOf(checkedLines);
        List<InvoiceSummary.LineDetail> details = new ArrayList<InvoiceSummary.LineDetail>();
        Totals totals = new Totals();

        for (InvoiceLine line : checkedLines) {
            InvoiceSummary.LineDetail detail = calculateLine(line, subtotalCents);
            details.add(detail);
            totals.add(detail);
        }

        return totals.toSummary(subtotalCents, details);
    }

    /**
     * Find the undiscounted invoice total before calculating any line. The
     * threshold applies to the whole invoice, including exempt items, so it
     * must not depend on the order in which lines happen to be processed.
     */
    private long subtotalOf(List<InvoiceLine> lines) {
        long subtotalCents = 0;
        for (InvoiceLine line : lines) {
            subtotalCents = Math.addExact(subtotalCents, grossOf(line));
        }
        return subtotalCents;
    }

    /** Calculate each monetary component before assembling the immutable detail. */
    private InvoiceSummary.LineDetail calculateLine(InvoiceLine line, long subtotalCents) {
        long grossCents = grossOf(line);
        long discountCents = discountPolicy.discountFor(grossCents, subtotalCents);
        long netCents = Math.subtractExact(grossCents, discountCents);
        long taxCents = taxPolicy.taxFor(line.getTaxCategory(), grossCents, netCents);
        return new InvoiceSummary.LineDetail(line.getProductCode(), grossCents,
                discountCents, netCents, taxCents);
    }

    private long grossOf(InvoiceLine line) {
        return Math.multiplyExact(line.getUnitPriceCents(), (long) line.getQuantity());
    }

    /** Accumulates independently rounded line amounts without silently wrapping. */
    private static final class Totals {
        private long discountsCents;
        private long taxesCents;
        private long payableCents;

        void add(InvoiceSummary.LineDetail detail) {
            discountsCents = Math.addExact(discountsCents, detail.getDiscountCents());
            taxesCents = Math.addExact(taxesCents, detail.getTaxCents());
            long linePayable = Math.addExact(detail.getNetCents(), detail.getTaxCents());
            payableCents = Math.addExact(payableCents, linePayable);
        }

        InvoiceSummary toSummary(long subtotalCents, List<InvoiceSummary.LineDetail> details) {
            return new InvoiceSummary(subtotalCents, discountsCents, taxesCents,
                    payableCents, details);
        }
    }

    /** Validate all input before starting the calculation. */
    private List<InvoiceLine> validateLines(List<InvoiceLine> lines) {
        if (lines == null) {
            throw new IllegalArgumentException("lines are required");
        }
        for (InvoiceLine line : lines) {
            if (line == null) {
                throw new IllegalArgumentException("line is required");
            }
        }
        return lines;
    }
}
