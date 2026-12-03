import type { Metadata } from 'next';

export const metadata: Metadata = { title: 'Terms of service' };

export default function TermsPage() {
  return (
    <article className="mx-auto max-w-3xl px-4 py-12 [&_h2]:mt-8 [&_h2]:text-xl [&_h2]:font-semibold [&_p]:mt-3 [&_p]:text-muted-foreground">
      <h1 className="text-3xl font-bold tracking-tight">Terms of service</h1>
      <p>
        These terms explain how Servora provides airtime, data, bill payment and related digital
        services. The final legal text is provided by the operator before launch.
      </p>
      <h2>Orders and payments</h2>
      <p>
        Prices are shown before you pay and are confirmed by our servers. An order is delivered only
        after your payment has been verified with the payment provider. Please check the phone,
        meter or smartcard number before confirming: deliveries to a number you entered cannot be
        reversed.
      </p>
      <h2>Failed deliveries and refunds</h2>
      <p>
        If a provider confirms that a delivery failed, the amount is refunded to your wallet or to
        the original payment method. Deliveries that cannot be confirmed immediately are checked
        with the provider before any refund is made.
      </p>
      <h2>Your account</h2>
      <p>
        Keep your password and wallet PIN private. Servora staff will never ask for your PIN,
        password or card details — on WhatsApp or anywhere else.
      </p>
      <h2 id="agents">Agents</h2>
      <p>
        Approved agents buy at agent prices from their agent wallet and earn commission on delivered
        sales and on purchases by people who sign up with their referral link. Commission is held
        for a short period before it is paid into the agent wallet. If a sale is reversed or
        refunded, its commission is reversed too; any amount already paid out is taken back from the
        wallet or from later commissions. Agents must not charge customers more than the price shown
        plus their own clearly stated service fee, and must not use referral links to refer
        themselves.
      </p>
      <h2 id="business">Business accounts</h2>
      <p>
        A business account is opened by an owner on behalf of a registered business and is verified
        by Servora before its wallet can be used. Owners and admins decide who may buy from the
        shared wallet and set monthly limits; every purchase records the member who made it. Opening
        a dedicated transfer account requires a BVN or NIN, which is passed to our licensed payment
        partner for the bank&apos;s checks and is not stored by Servora.
      </p>
    </article>
  );
}
