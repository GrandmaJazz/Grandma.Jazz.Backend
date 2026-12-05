
require('dotenv').config(); 

const stripeSecretKey = process.env.STRIPE_SECRET_KEY;

if (!stripeSecretKey || stripeSecretKey === 'your_stripe_secret_key' || stripeSecretKey.trim() === '') {
  console.error('ERROR: Stripe Secret Key ไม่ถูกกำหนดหรือไม่ถูกต้อง!');
  console.error('กรุณาตรวจสอบไฟล์ .env และตั้งค่า STRIPE_SECRET_KEY ให้ถูกต้อง');
} else {
  console.log('Stripe payment service configured.');
}

const stripe = require('stripe')(stripeSecretKey);
const mongoose = require('mongoose');
const Stock = require('../models/GarmentStock');
const Lock = require('../models/GarmentPurchaseLock');
const { createGarmentRefresh } = require('./garmentReconciliationRefresh');
const { PILOT, catalogSlug, orderGarmentSlugs, isGarmentsQuote, startPilotOrder, reconcilePilot } = require('./garmentsPilot');
const Order = require('../models/Order');
const Ticket = require('../models/Ticket');
const Discount = require('../models/Discount');
const { ORDER_STATUS } = require('../config/constants');
const { sendOrderNotificationToAdmins, sendOrderConfirmationToCustomer } = require('./emailService');


const { getOrderCheckoutSession, cancelOrderCheckout } = require('./checkoutSessionLifecycle');
const { reconcileOrderPayment } = require('./orderPaymentReconciliation');
const { reconcileTicketPayment } = require('./ticketPaymentReconciliation');
const garmentsDependencies = { Order, Discount, Stock, Lock,
  transaction: action => mongoose.connection.transaction(action), };
const reconciliationDependencies = {
  reconcileGarments: (session, order) => reconcilePilot(session, order, garmentsDependencies),
  Order, Discount,
  // Customer email setup remains deferred; do not enable it as part of payment
  // verification. Existing transport functions are used only on explicit opt-in.
  get notificationsEnabled() { return process.env.ORDER_EMAIL_ENABLED === 'true'; },
  notify: async order => {
    await sendOrderNotificationToAdmins(order);
    await sendOrderConfirmationToCustomer(order);
  },
};
const hasLiveStripeKey = () => /^(sk|rk)_live_/.test(stripeSecretKey || '');
const garmentsPilotConfigured = async () => {
  if (process.env.GARMENTS_013_PILOT === 'false') return false;
  if (process.env.NODE_ENV !== 'production' && process.env.GARMENTS_013_PILOT === 'true') return true;
  return hasLiveStripeKey() && !!await Stock.exists({ _id: PILOT, pilotOpen: true });
};
const garmentsCatalogConfigured = () => process.env.GARMENTS_CATALOG === 'true' &&
  (process.env.NODE_ENV !== 'production' || hasLiveStripeKey());
const refreshers = new Map();
function refreshGarmentHold(slug=PILOT) {
  if (slug !== PILOT && !catalogSlug(slug)) return Promise.resolve();
  if (!refreshers.has(slug)) refreshers.set(slug, createGarmentRefresh({
    findHeld: () => Stock.findOne({ _id:slug, state:'held' }).select('order').lean(),
    findOrder: id => Order.findById(id).select('checkoutSessionId').lean(),
    retrieve: id => stripe.checkout.sessions.retrieve(id),
    reconcile: session => reconcileOrderPayment(session,reconciliationDependencies),
    warn: type => console.warn('GARMENTS stock refresh failed:',type),
  }));
  return refreshers.get(slug)();
}
const checkGarmentsMerchant = async () => {
  if (!hasLiveStripeKey()) return { liveKey:false, chargesEnabled:false };
  const account = await stripe.accounts.retrieve();
  return { liveKey:true, chargesEnabled:account.charges_enabled === true, merchantCountry:account.country };
};
const lifecycleDependencies = {
  Order, stripe,
  get clientUrl() { return process.env.CLIENT_URL; },
  onGarmentsLifecycle: session => reconcileOrderPayment(session, reconciliationDependencies),
  onPaid: session => reconcileOrderPayment(session, reconciliationDependencies),
};
const retryOrderCheckoutSession = (orderId, quote) => getOrderCheckoutSession(orderId, quote, lifecycleDependencies);
const cancelCheckoutSession = orderId => cancelOrderCheckout(orderId, lifecycleDependencies);
const createCheckoutSession = async (quote, userId, shippingAddress, contactPhone) => {
  const garments = isGarmentsQuote(quote);
  if (garments) {
    const slugs=orderGarmentSlugs(quote);
    if ((slugs.includes(PILOT) && !await garmentsPilotConfigured()) ||
        (slugs.some(s=>s!==PILOT) && !garmentsCatalogConfigured()))
      throw Object.assign(new Error('GARMENTS checkout is not open yet.'), { status:503 });
  }
  const details = {
    user: userId, orderItems: garments ? quote.orderItems.map(item => ({ ...item, price: item.unitMinor / 100 })) : quote.orderItems,
    ...(garments ? { currency: quote.currency, fulfillment: quote.fulfillment } : {}),
    shippingAddress, contactPhone,
    destinationCountry: quote.destinationCountry, shippingCost: quote.shipping.shippingCents / 100,
    discountCode: quote.discountCode, discountAmount: quote.discountCents / 100,
    totalAmount: quote.totalCents / 100, checkoutQuote: quote, status: ORDER_STATUS.PENDING, checkoutSessionAttempt: 1,
  };
  const order = garments ? await startPilotOrder(details, { ...garmentsDependencies,
    requirePilotOpen: process.env.NODE_ENV === 'production' || process.env.GARMENTS_013_PILOT !== 'true' }) : await Order.create(details);
  try {
    return await getOrderCheckoutSession(order._id, quote, lifecycleDependencies);
  } catch (err) {
    // The pending, owner-checked order is the recovery path for a payment call
    // whose outcome is unknown. A second submission must not create a new hold.
    if (garments) throw Object.assign(new Error('Payment could not be opened. Use Orders to retry the existing checkout.'), { status: err.status || 503 });
    throw err;
  }
};

const createTicketCheckoutSession = async (ticketId, userId) => {
  try {
    if (!stripeSecretKey || stripeSecretKey === 'your_stripe_secret_key' || stripeSecretKey.trim() === '') {
      throw new Error('ไม่พบ Stripe API Key ที่ถูกต้อง กรุณาตรวจสอบการตั้งค่าในไฟล์ .env');
    }

    const ticket = await Ticket.findById(ticketId)
      .populate('event', 'title eventDate ticketPrice')
      .populate('user', 'name email phone');

    if (!ticket || ticket.user._id.toString() !== userId.toString()) {
      throw new Error('ไม่พบตั๋วหรือไม่มีสิทธิ์เข้าถึง');
    }

    const now = new Date();
    const eventDate = new Date(ticket.event.eventDate);
    if (eventDate < now) {
      throw new Error('ไม่สามารถชำระเงินสำหรับงานที่จัดไปแล้ว งานนี้จัดผ่านไปแล้ว');
    }

    if (ticket.status === 'paid') {
      throw new Error('ตั๋วนี้ชำระเงินแล้ว');
    }

    if (ticket.status === 'cancelled') {
      throw new Error('ตั๋วนี้ถูกยกเลิกแล้ว');
    }

    const lineItems = [{
      price_data: {
        currency: 'usd',
        product_data: {
          name: `${ticket.event.title} - Concert Tickets`,
          description: `${ticket.quantity} ticket(s) for ${ticket.event.title}`,
          images: [`${process.env.CLIENT_URL}/images/concert-ticket.jpg`] 
        },
        unit_amount: Math.round(ticket.event.ticketPrice * 100) 
      },
      quantity: ticket.quantity
    }];

    const successUrl = `${process.env.CLIENT_URL}/ticket-checkout/success?session_id={CHECKOUT_SESSION_ID}`;
    const cancelUrl = `${process.env.CLIENT_URL}/ticket-checkout/cancel?ticketId=${ticketId}`;
    
    console.log('Creating Stripe ticket checkout session with URLs:', { successUrl, cancelUrl });

    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      line_items: lineItems,
      mode: 'payment',
      success_url: successUrl,
      cancel_url: cancelUrl,
      customer_email: ticket.user.email,
      metadata: {
        ticketId: ticket._id.toString(),
        type: 'ticket' 
      }
    });

    console.log('Stripe ticket checkout session created successfully:', session.id);
    return { session, ticket };
  } catch (error) {
    console.error('Stripe ticket checkout error:', error);
    throw new Error('ไม่สามารถสร้าง ticket checkout session ได้: ' + (error.message || 'Unknown error'));
  }
};

const verifyPayment = async (sessionId, userId) => {
  if (!userId) throw Object.assign(new Error('Sign in to verify this payment.'), { status: 401 });
  if (typeof sessionId !== 'string' || !/^cs_[a-zA-Z0-9_]{1,240}$/.test(sessionId)) {
    throw Object.assign(new Error('Enter a valid checkout session.'), { status: 400 });
  }
  const session = await stripe.checkout.sessions.retrieve(sessionId);
  return reconcileOrderPayment(session, reconciliationDependencies, userId);
};

const verifyTicketPayment = async (sessionId, userId) => {
  if (!userId) throw Object.assign(new Error('Sign in to verify this payment.'), { status: 401 });
  if (typeof sessionId !== 'string' || !/^cs_[a-zA-Z0-9_]{1,240}$/.test(sessionId)) {
    throw Object.assign(new Error('Enter a valid checkout session.'), { status: 400 });
  }
  const session = await stripe.checkout.sessions.retrieve(sessionId);
  return reconcileTicketPayment(session, Ticket, userId);
};

const handleWebhook = async (payload, signature) => {
  try {
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!webhookSecret || webhookSecret === 'your_stripe_webhook_secret') {
      console.warn('คำเตือน: STRIPE_WEBHOOK_SECRET ไม่ถูกกำหนดหรือเป็นค่าเริ่มต้น');
    }

    const event = stripe.webhooks.constructEvent(
      payload,
      signature,
      webhookSecret
    );
    
    console.log('Received Stripe webhook event:', event.type);
    
    if (event.type === 'checkout.session.completed') {
      const session = event.data.object;
      
      if (session.payment_status === 'paid') {
        if (session.metadata?.type === 'ticket') {
          await reconcileTicketPayment(session, Ticket);
        } else if (session.metadata?.type === 'order') {
          await reconcileOrderPayment(session, reconciliationDependencies);

        }
      }
    }
    
    if (event.type === 'checkout.session.expired' && event.data.object.metadata?.type === 'order' &&
        ['shipping', 'cafe_pickup'].includes(event.data.object.metadata.fulfillment)) {
      await reconcileOrderPayment(event.data.object, reconciliationDependencies);
    }
    return { received: true };
  } catch (error) {
    console.error('Webhook processing failed:', error.type || error.name);
    throw error;
  }
};

module.exports = { 
  garmentsPilotConfigured, garmentsCatalogConfigured, refreshGarmentHold, checkGarmentsMerchant,
  createCheckoutSession,
  retryOrderCheckoutSession,
  cancelCheckoutSession,
  verifyPayment, 
  handleWebhook,
  createTicketCheckoutSession, 
  verifyTicketPayment 
};