import 'package:flutter/material.dart';
import '../settings/app_settings.dart';
import '../widgets/app_scaffold.dart';

/// Privacy Policy + Terms & Conditions + Driver Terms — privacy.html /
/// terms.html / driver-terms.html parity.
/// Full text bundled (website source of truth: terms & driver terms
/// 21 October 2026, privacy 1 October 2026).
enum LegalPage { privacy, terms, driverTerms }

class LegalScreen extends StatelessWidget {
  final AppSettings settings;
  final LegalPage page;
  const LegalScreen(
      {super.key, required this.settings, required this.page});

  String get _title {
    if (page == LegalPage.privacy) return 'Privacy Policy';
    if (page == LegalPage.terms) return 'Terms & Conditions';
    return 'Driver Terms & Conditions';
  }

  String get _updated => page == LegalPage.privacy
      ? 'Last updated: 1 October 2026'
      : 'Last updated: 21 October 2026';

  @override
  Widget build(BuildContext context) {
    return AppScaffold(
      settings: settings,
      title: _title,
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          Text(_title, style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 20)),
          Text(_updated,
              style: const TextStyle(color: Colors.grey, fontSize: 12)),
          const SizedBox(height: 12),
          if (page == LegalPage.privacy)
            ..._privacy()
          else if (page == LegalPage.terms)
            ..._terms()
          else
            ..._driverTerms(),
          const SizedBox(height: 24),
        ],
      ),
    );
  }

  List<Widget> _privacy() => const [
        Text(
            'ApnaShift ("we", "our") respects your privacy. This policy explains what data we collect, why we collect it, and what your rights are — in accordance with India\'s Digital Personal Data Protection Act (DPDP Act).'),
        SizedBox(height: 12),
        Text('1. What data we collect',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            '• Name — to identify your account and bookings.\n• Phone number — for login, booking updates, and support communication.\n• Pickup and drop addresses — to complete your shifting booking.\n• Booking history — a record of your past and ongoing bookings.\n• Vehicle details (for drivers) — registration details such as vehicle type, vehicle number, license, and service area.'),
        SizedBox(height: 12),
        Text('2. Why we collect it',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            '• To process bookings — your details are required for pickup, pricing, and scheduling.\n• To assign a driver — address and requirement data is used to match you with a driver with the right vehicle and service area.\n• For support — to contact you and provide assistance if any issue arises.\nWe do not use your data for any purpose other than those described here.'),
        SizedBox(height: 12),
        Text('3. Who we share it with',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            '• Only the information required for your booking — for example, the assigned driver receives the pickup/drop address and phone number, and the customer receives the driver\'s name and vehicle number.\n• We do not sell your data to third parties — your personal data is never shared for advertising or marketing purposes.'),
        SizedBox(height: 12),
        Text('4. How long we store your data',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            'Your data is retained only for as long as necessary for bookings, support, and legal record-keeping. When you delete your account, your personal data is removed from our active systems (except for records we are legally required to retain).'),
        SizedBox(height: 12),
        Text('5. Your rights',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            'You have the right to view, update, and request deletion of your data. Contact: support@apnashift.in — send "data request" from your registered phone number so we can verify identity.'),
        SizedBox(height: 12),
        Text('6. Security',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            '• Passwords are stored in hashed form — we can never view your actual password.\n• Data is transmitted over HTTPS.\n• Internal access is limited to authorized staff only.'),
        SizedBox(height: 12),
        Text('7. Questions',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            'If you have any questions about privacy, write to support@apnashift.in — we will respond.'),
      ];

  List<Widget> _terms() => const [
        Text(
            'Disclaimer: ApnaShift is currently in a testing/beta phase. These terms are kept simple and may change over time.',
            style: TextStyle(fontWeight: FontWeight.w600)),
        SizedBox(height: 12),
        Text('1. What the service is',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            'ApnaShift is a platform that connects customers with independent drivers for shifting and transportation (including options such as pickup, mini truck, and mini tractor). We do not operate vehicles ourselves — we provide booking, price estimates, and driver-matching services.'),
        SizedBox(height: 12),
        Text('2. Booking details',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            '• The details you enter form the basis of your booking: pickup and drop address, moving date and time, vehicle type, household items with quantities, and helper requirements.\n• Please review the booking summary before you confirm. After confirmation, changes go through a reschedule request or a new booking.\n• If the details you provide are wrong or incomplete — wrong address, understated item count, unavailable access or floor — extra time or charges may apply and are your responsibility.\n• The vehicle type you choose must suit the load. If the driver finds the load does not fit the vehicle, the trip may need to be rebooked with a larger vehicle.\n• Your contact details are shared with the assigned driver so the trip can happen, and the driver details are shared with you.'),
        SizedBox(height: 12),
        Text('3. Fare and payment',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            '• Estimated fare — shown after you request an estimate, based on distance, vehicle type, and the items you entered. It is an estimate, not a fixed price.\n• Final applicable charges — confirm the final fare with the driver before loading starts. It can differ from the estimate if distance, waiting time, loading effort, or the actual load differs from what you entered.\n• Helper charges — shown separately when you ask for a helper, and payable in addition to the fare.\n• Payment method — pay the driver directly, by cash or UPI. ApnaShift currently has no in-app payment, so the app will not charge you.\n• Cancellation charges and refunds — any charge that applies is shown to you before you confirm a cancellation. Refunds of anything already paid go back by the same method you paid, within a reasonable period.'),
        SizedBox(height: 12),
        Text('4. Goods inventory',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            '• You must give an accurate inventory of what is being moved — item names, quantities, and anything special about them.\n• Where we ask, you must clearly disclose fragile goods (glass, electronics, décor), unusually heavy goods (safes, appliances, machinery), and high-value goods (jewellery, cash, documents, collectables).\n• Goods you do not declare are carried at your own risk — neither ApnaShift nor the driver is responsible for damage to or loss of an item that was not declared.'),
        SizedBox(height: 12),
        Text('5. Packing responsibility',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            '• Unless agreed otherwise, the customer packs the goods and supplies the packing materials — cartons, tape, bubble wrap, blankets, and so on.\n• The driver is responsible for loading, stacking, securing, and unloading safely — not for whether your packing is adequate.\n• Damage caused by weak, missing, or unsuitable packing stays the customer\'s responsibility, even when the item was handled carefully.'),
        SizedBox(height: 12),
        Text('6. Pre-existing damage',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            '• Before pickup, photograph your items or write a short inventory with condition notes. This is the clearest way to show damage that already existed.\n• Time-stamped photos taken before loading help separate pre-existing damage from damage that happens in transit.\n• Do this especially for anything already scratched, chipped, dented, cracked, or not working.'),
        SizedBox(height: 12),
        Text('7. Prohibited goods',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            'ApnaShift cannot transport the following. This list is not exhaustive, and any item prohibited by law is automatically excluded:'),
        Text(
            '• Explosives, firecrackers, fireworks, and ammunition.\n• Flammable liquids and gases — petrol, diesel, kerosene, LPG cylinders, paint thinner, solvents.\n• Corrosive or toxic substances — acids, pesticides, industrial chemicals.\n• Illegal goods, narcotics, stolen property, and anything the law forbids from being carried.\n• Animals, people, and human remains.\n• Loose cash, gold, and jewellery — carried only if declared, and then at your own risk.\n• Items beyond safe manual handling limits or needing specialist equipment or permits.'),
        Text(
            'If a prohibited item is found at pickup, the driver may refuse to load it. The booking may then be treated as cancelled under section 11.'),
        SizedBox(height: 12),
        Text('8. Pickup and delivery',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            '• Pickup confirmation — the trip begins when the driver reaches the pickup point and both sides agree on the item count.\n• Delivery confirmation — at the drop, count the items together and confirm delivery in the app.\n• Item count — the count recorded at pickup is the reference count for delivery. If you disagree with it, say so before loading starts.\n• Discrepancies — report anything missing, damaged, or wrong before the driver leaves, or as soon as you notice it, using the booking dispute option or support@apnashift.in with your booking ID.'),
        SizedBox(height: 12),
        Text('9. Damage or loss claims',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            '• How to report — email support@apnashift.in or raise a dispute on the booking, with the booking ID, the item details, and what happened.\n• Useful evidence — your pre-pickup photos, photos of the damage, photos of the packaging and of the condition at delivery, your inventory list, and how quickly you reported it.\n• How the claim is reviewed — support hears both the customer and the driver, reviews the evidence, and may ask for more information. We then share the outcome with you.\n• Our role is to facilitate a resolution. We do not promise a particular compensation, and claims that are not notified with evidence cannot be assessed.'),
        SizedBox(height: 12),
        Text('10. Liability and insurance',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            '• ApnaShift\'s actual role — booking, price estimates, driver matching, and support. We do not own or operate the vehicles, and we do not physically handle your goods.\n• The driver\'s actual role — an independent driver who is responsible for loading, transporting, unloading, and taking reasonable care of your goods during the trip.\n• Insurance — ApnaShift does not currently provide insurance for damage to or loss of goods. Any insurance is the driver\'s own arrangement, if any. Please do not assume your goods are covered.\n• Lawful limits — the responsibilities above are limited only to the extent permitted by applicable law, and nothing here removes rights you have by law that cannot lawfully be excluded.\n• To be clear, we do not offer blanket immunity from responsibility, nor do we guarantee compensation. Responsibility follows the actual role of each party.'),
        SizedBox(height: 12),
        Text('11. Cancellation and delays',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            '• Customer cancellation — free at any time before the booking is confirmed. If you cancel after confirmation, no charge currently applies during the testing phase.\n• After the driver has arrived — speak directly with the driver and be mindful of their time. Any waiting or return charge must be agreed with the driver before you pay.\n• Driver cancellation — if the driver cancels, we try to match you with another driver, or you can cancel free of charge. Nothing is due from you.\n• Delays — traffic, weather, loading time, and route restrictions can cause delays. Arrival times we show are indicative, not guaranteed.\n• Rescheduling — ask for a new date or time. It depends on driver availability, and changes close to the scheduled slot may not be possible.'),
        SizedBox(height: 12),
        Text('12. Privacy and consent',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            '• We use your contact details, pickup and drop addresses, identity details you provide, and booking records to run and support your booking.\n• Only what the booking needs is shared — the assigned driver gets your address and phone number, and you get the driver name and vehicle number.\n• We protect these records, keep them only as long as needed for bookings, support, disputes, and legal requirements, and we never sell them.\n• By confirming a booking you consent to this use of your details for that booking. Full detail is in our Privacy Policy.'),
        SizedBox(height: 12),
        Text('13. Account suspension and bans',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            'Providing an incorrect phone number, creating fake bookings, behaving inappropriately with a driver, or misusing the system may result in ApnaShift suspending or banning your account — including without prior notice in cases of serious misuse.'),
        SizedBox(height: 12),
        Text('14. Dispute resolution',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            '• Support channel — write to support@apnashift.in, or raise a dispute on the booking itself. We will hear both sides and try to resolve it.\n• Escalation — if you are not satisfied, reply with escalation in the subject line and a senior member of the team will review the matter again.\n• Legal rights — nothing here limits the rights you have under applicable Indian consumer law. If the matter is not resolved, the laws of Indore (Madhya Pradesh) apply and the courts at Indore have jurisdiction.'),
      ];

  List<Widget> _driverTerms() => const [
        Text(
            'Disclaimer: ApnaShift is currently in a testing/beta phase. These terms are kept simple and may change over time.',
            style: TextStyle(fontWeight: FontWeight.w600)),
        SizedBox(height: 12),
        Text('1. What these terms are',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            '• These Driver Terms apply to you once you register as a driver on ApnaShift, and they apply to every booking you accept.\n• By registering and by accepting a booking, you agree to these terms together with the general Terms and Conditions and the Privacy Policy.\n• They are written to reflect how the platform works today. The updated version published on this page is the one that applies.'),
        SizedBox(height: 12),
        Text('2. Driver identity verification',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            '• We collect your identity and driving details and an ApnaShift reviewer checks your application before any booking is offered to you.\n• You must be the person named on the documents you submit, and you must give us anything we reasonably ask for to verify you.\n• Approval is not permanent. An application can be pending, approved, or rejected, and an approved profile can be reviewed again at any time.\n• Verification does not move responsibility onto ApnaShift — you remain responsible for being licensed, fit, and lawful to drive.'),
        SizedBox(height: 12),
        Text('3. Vehicle verification',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            '• Before approval we check the vehicle details you submit: registration certificate (RC) number, vehicle category, insurance expiry, permits, pollution certificate, and fitness documents where they apply to your vehicle.\n• Only the vehicle on your approved profile may be used for a booking. Taking a different vehicle without updating your profile is a breach.\n• If the vehicle changes, or any document lapses, you must update it before you accept another booking.'),
        SizedBox(height: 12),
        Text('4. Document accuracy',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            '• Every document you submit must be genuine, your own, and currently valid. A forged, borrowed, altered, or expired document is a serious breach.\n• Report promptly: expiry of your licence, RC, insurance, permit, or fitness; any suspension, cancellation, or restriction on your licence; and any change of vehicle or ownership.\n• If a document looks false, expired, suspended, or altered, we may pause offers of new bookings to you while it is looked into.'),
        SizedBox(height: 12),
        Text('5. Booking acceptance',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            '• Accept only a booking you can complete safely and lawfully — the right vehicle for the load, enough time, and you are fit to drive.\n• Do not accept a booking you already know you cannot perform, including one with the wrong vehicle type, one too far away, or one that overlaps a trip you already accepted.\n• Once you accept, the customer is relying on you. Treat an accepted booking as a commitment, not a suggestion.'),
        SizedBox(height: 12),
        Text('6. Fare transparency',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            '• Charge the fare confirmed for that booking and follow the platform pricing rules shown to you.\n• The platform works out commission and your earning from that same confirmed fare, and shows you the commission rate, the commission amount, and what you earn before you accept.\n• Unauthorised extra charges are prohibited. You may not add a charge the customer has not agreed to, inflate waiting time or distance, or demand more than the agreed fare.\n• If the job genuinely grows — more items, an extra floor, extra distance — agree the extra amount with the customer before you start, so the price is clear to both sides.\n• Overcharging is treated as misconduct under section 14.'),
        SizedBox(height: 12),
        Text('7. Goods handling',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            '• Take reasonable care of the goods through loading, transport, unloading, and delivery — handle gently, stack safely, secure the load, and shield it from rain, dust, and shifting.\n• You are responsible for the goods while they are in your custody on the trip.\n• Never overload, drop, drag, or crush goods to save time. Speed never justifies rough handling.\n• If you believe the load is unsafe to carry, say so before loading rather than setting off with it.'),
        SizedBox(height: 12),
        Text('8. Packing and loading',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            '• Packing and packing materials are the customer\'s responsibility unless you agree otherwise. Your responsibility is loading, securing, and unloading safely.\n• Helpers are arranged and paid by the customer to help with lifting. You direct the loading; you are not expected to lift an unsafe single item on your own.\n• Loading equipment — trolley, ramp, ropes, enough hands — must be available for the job. If it is not, raise it with the customer before loading or decline the booking.\n• Never exceed the safe carrying capacity of your vehicle or the capacity recorded on your profile, even if the customer asks you to.\n• Refuse unsafe or prohibited items — those beyond safe manual handling, or the items listed as prohibited in the general Terms and Conditions.'),
        SizedBox(height: 12),
        Text('9. Pickup evidence',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            '• Confirm the inventory with the customer at pickup. The item count recorded at pickup is the reference count for delivery.\n• Where practical, note and photograph visible pre-existing damage before loading, and point out fragile or high-value items while the customer is present.\n• If what the customer described and what you can see do not match, say so before loading and record the difference.'),
        SizedBox(height: 12),
        Text('10. Delivery confirmation',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            '• Deliver to the address on the booking, count the items with the customer, and get any discrepancy recorded before you leave.\n• Mark a booking delivered only once the goods are actually unloaded at the drop. Never mark it delivered early to close a trip or to release payment.\n• The trip status must move in order: accepted, arrived, in transit, delivered. Recording delivery when nothing was delivered is fraud under section 14.\n• On a cash booking, confirm that you collected the cash only after the customer has actually paid you.'),
        SizedBox(height: 12),
        Text('11. Damage, loss and negligence',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            '• If a customer reports damage, loss, or a short delivery, the complaint is investigated. We take statements from both sides and look at the evidence — the pickup inventory, photos from either side, the condition at delivery, and how quickly it was reported.\n• Where the evidence shows goods were damaged or lost through a lack of reasonable care on your part, responsibility follows that evidence and applicable law.\n• ApnaShift does not provide insurance for goods. Any insurance for your vehicle or third-party liability is your own arrangement, and you must keep it valid.\n• Nothing here removes the customer\'s rights under law, and nothing here removes your rights under law.'),
        SizedBox(height: 12),
        Text('12. Payment and commission',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            '• The customer pays you directly, by cash or UPI to your UPI ID. ApnaShift never collects the fare and does not hold your money.\n• Platform commission: we charge a commission on each delivered trip — 15% by default, set by ApnaShift. The rate, the commission amount, and what you earn are shown to you on the trip, and the rate that applies is the one fixed when the booking was created.\n• Commission due: commission you owe builds up on your account. Once it passes the platform limit, you cannot accept new trips until it is settled.\n• Settlement schedule: commission is grouped into weekly periods running Monday to Sunday and settled by ApnaShift. A period is due, partially paid, paid, or disputed, and a week past its date with an outstanding balance shows as overdue.\n• Receipts: your ledger, commission due, weekly earnings, and settlement periods are available in the driver area, and each settlement carries a reference number you can keep.\n• Cash trips are recorded as collected once you confirm the customer paid you; UPI trips are recorded as collected at delivery.\n• Disputes about money: flag a dispute on the booking with your reason, or write to support. A flag records the dispute and does not change any figure by itself — amounts are corrected only through a reviewed adjustment.'),
        SizedBox(height: 12),
        Text('13. Customer conduct and privacy',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            '• Treat every customer with respect. Harassment, abuse, threats, discrimination, or unsafe conduct ends the trip and is a serious breach.\n• Customer details — name, phone number, addresses, inventory — are shared with you only so you can complete their booking.\n• Do not misuse them: no contacting a customer about anything unrelated to their booking, no saving or sharing their number, and no disclosing their personal data or the contents of their load to anyone else.\n• Never ask a customer for their OTP, password, card details, or payment credentials.'),
        SizedBox(height: 12),
        Text('14. Cancellations and misconduct',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            '• No-show: if you do not reach the pickup within the agreed window and cannot be reached, the customer may cancel without charge and the booking counts against you.\n• Unjustified cancellation: repeatedly cancelling an accepted booking without a good reason — breakdown, emergency, illness — counts against you. Tell us the reason as soon as you can.\n• Serious misconduct includes fraud, fake delivery records, forged documents, overcharging, unsafe conduct, tampering with trip status, and taking a booking off-platform to avoid commission.\n• We investigate complaints first — hearing you and the customer and looking at the evidence — before acting.\n• Action is proportionate to the issue: a warning, a flag for review, a pause on new bookings, rejection of an application, or removal of platform access in serious cases.'),
        SizedBox(height: 12),
        Text('15. Disputes and termination',
            style:
                TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        Text(
            '• Support channel — write to support@apnashift.in or raise the dispute on the booking itself. We will hear both sides.\n• Appeal — if you disagree with a decision, including a rejection or a pause on your account, reply with escalation in the subject line and a senior member of the team will review it again.\n• Suspension stops new bookings while keeping your account and history. Termination ends your access to the platform for serious or repeated breaches.\n• Ending access does not erase the record. Your delivered trips and any commission balance stay in your ledger, and settlement continues as described in section 12.\n• Legal rights — nothing here limits rights you have under applicable Indian law. Unresolved matters follow the laws of Indore (Madhya Pradesh), and the courts at Indore have jurisdiction.'),
      ];
}
