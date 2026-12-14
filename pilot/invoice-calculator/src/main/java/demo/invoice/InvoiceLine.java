package demo.invoice;

/** An immutable input line; monetary values are expressed in cents. */
public final class InvoiceLine {
    private final String productCode;
    private final int quantity;
    private final long unitPriceCents;
    private final TaxCategory taxCategory;

    public InvoiceLine(String productCode, int quantity, long unitPriceCents, TaxCategory taxCategory) {
        if (productCode == null || productCode.trim().isEmpty()) {
            throw new IllegalArgumentException("product code is required");
        }
        if (quantity <= 0 || unitPriceCents < 0 || taxCategory == null) {
            throw new IllegalArgumentException("invalid invoice line");
        }
        this.productCode = productCode;
        this.quantity = quantity;
        this.unitPriceCents = unitPriceCents;
        this.taxCategory = taxCategory;
    }

    public String getProductCode() { return productCode; }
    public int getQuantity() { return quantity; }
    public long getUnitPriceCents() { return unitPriceCents; }
    public TaxCategory getTaxCategory() { return taxCategory; }
}
