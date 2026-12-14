package demo.invoice;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/** Immutable invoice totals and per-line breakdown in input order. */
public final class InvoiceSummary {
    private final long grossCents;
    private final long discountCents;
    private final long taxCents;
    private final long totalCents;
    private final List<LineDetail> lines;

    InvoiceSummary(long grossCents, long discountCents, long taxCents,
                   long totalCents, List<LineDetail> lines) {
        this.grossCents = grossCents;
        this.discountCents = discountCents;
        this.taxCents = taxCents;
        this.totalCents = totalCents;
        this.lines = Collections.unmodifiableList(new ArrayList<LineDetail>(lines));
    }

    public long getGrossCents() { return grossCents; }
    public long getDiscountCents() { return discountCents; }
    public long getTaxCents() { return taxCents; }
    public long getTotalCents() { return totalCents; }
    public List<LineDetail> getLines() { return lines; }

    public static final class LineDetail {
        private final String productCode;
        private final long grossCents, discountCents, netCents, taxCents;

        LineDetail(String productCode, long grossCents, long discountCents,
                   long netCents, long taxCents) {
            this.productCode = productCode;
            this.grossCents = grossCents;
            this.discountCents = discountCents;
            this.netCents = netCents;
            this.taxCents = taxCents;
        }
        public String getProductCode() { return productCode; }
        public long getGrossCents() { return grossCents; }
        public long getDiscountCents() { return discountCents; }
        public long getNetCents() { return netCents; }
        public long getTaxCents() { return taxCents; }
    }
}
