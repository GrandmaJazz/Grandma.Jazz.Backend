//backend/src/controllers/orderController.js
const asyncHandler = require('express-async-handler');
const Order = require('../models/Order');
const User = require('../models/User');
const Product = require('../models/Product');
const Discount = require('../models/Discount');
const { createCheckoutSession, verifyPayment, retryOrderCheckoutSession, cancelCheckoutSession, garmentsPilotConfigured, garmentsCatalogConfigured, refreshGarmentHold, checkGarmentsMerchant } = require('../services/stripeService');
const Stock = require('../models/GarmentStock');
const { PILOT, catalogSlug, includesGarments, isGarmentsQuote, pilotAddress, quotePilot, updatePilotStock } = require('../services/garmentsPilot');
const { createFrankfurterRates } = require('../services/frankfurterRates');
const { createOpenExchangeRates } = require('../services/openExchangeRates');
const { ORDER_STATUS } = require('../config/constants');

const { buildQuote, assertQuoteAccepted, defaultConfig } = require('../services/checkoutQuote');
const { SHIRT_ID, shirtCanSell, shirtStockMessage } = require('../services/shirtStock');
const quoteDependencies = {
  findProducts: ids => Product.find({ _id: { $in: ids } }),
  findDiscount: code => Discount.findOne({ code }),
  hasPaidOrder: user => Order.exists({ user, isPaid: true }),
};
const getRates = process.env.GARMENTS_FX_APP_ID
  ? createOpenExchangeRates({ appId: process.env.GARMENTS_FX_APP_ID })
  : createFrankfurterRates();
const pilotEnabled = async () => (await garmentsPilotConfigured());
const quoteFor = async (input, userId) => includesGarments(input?.orderItems)
  ? quotePilot(input, userId, { ...quoteDependencies, Stock, getRates, enabled: await pilotEnabled(), catalogEnabled: garmentsCatalogConfigured() })
  : buildQuote(input, userId, quoteDependencies);

const garmentAvailability = asyncHandler(async (req, res) => {
  const enabled = await pilotEnabled();
  let stock = enabled ? await Stock.findById(PILOT).select('state').lean() : null;
  if (stock?.state === 'held') {
    // The buyer return and a configured webhook are fast paths. A new shop
    // visit also checks an unresolved hold so expiry cannot strand it.
    const refreshed = await new Promise(resolve => {
      const limit = setTimeout(() => resolve(false), 1600);
      void refreshGarmentHold().then(() => { clearTimeout(limit); resolve(true); });
    });
    if (refreshed) stock = await Stock.findById(PILOT).select('state').lean();
  }
  res.set('Cache-Control', 'no-store').json({ enabled, available: stock?.state === 'available', sold: stock?.state === 'sold' });
});
const garmentsPreflight = asyncHandler(async (_req,res) => {
  const results = await Promise.allSettled([
    checkGarmentsMerchant(), getRates(), Stock.findById(PILOT).select('state').lean(),
  ]);
  const safeMerchant = results[0].status === 'fulfilled' ? results[0].value : null;
  res.set('Cache-Control','no-store').json({ merchant:safeMerchant, ratesReady:results[1].status==='fulfilled',
    stockReady:results[2].status==='fulfilled', stock:results[2].status==='fulfilled'?results[2].value?.state||'unconfirmed':null,
    enabled:await pilotEnabled() });
});
const setGarmentsCheckoutEnabled = asyncHandler(async (req,res) => {
  if (typeof req.body?.enabled !== 'boolean') throw Object.assign(new Error('Choose open or paused.'),{status:400});
  const enabled = req.body.enabled;
  if (enabled) {
    if (process.env.GARMENTS_013_PILOT === 'false') throw Object.assign(new Error('Checkout is paused in server settings.'),{status:409});
    const [merchant] = await Promise.all([checkGarmentsMerchant(), getRates()]);
    if (!merchant.liveKey || !merchant.chargesEnabled || merchant.merchantCountry !== 'TH')
      throw Object.assign(new Error('Grandma Jazz’s Thailand Stripe card payments are not ready.'),{status:409});
  }
  const result = await Stock.updateOne({ _id:PILOT, ...(enabled ? {state:'available'} : {}) }, { $set:{pilotOpen:enabled} });
  if (result.matchedCount !== 1) throw Object.assign(new Error('Confirm Edition 013 is available at the café first.'),{status:409});
  res.set('Cache-Control','no-store').json({enabled:await pilotEnabled()});
});
const setGarmentAvailability = asyncHandler(async (req, res) => {
  const state = await updatePilotStock(Stock, req.body?.state);
  res.set('Cache-Control', 'no-store').json({ state });
});

const catalogEdition = req => {
  if (!catalogSlug(req.params.slug)) throw Object.assign(new Error('Edition not found.'),{status:404});
  return req.params.slug;
};
const catalogAvailability = asyncHandler(async(req,res)=>{
  const slug=catalogEdition(req), gate=garmentsCatalogConfigured();
  const find=()=>Stock.findById(slug).select('state catalogOpen').lean();
  let item=await find();
  if (gate && item?.state==='held') {
    const refreshed=await new Promise(resolve=>{
      const t=setTimeout(()=>resolve(false),1600);
      void refreshGarmentHold(slug).then(()=>{clearTimeout(t);resolve(true);});
    });
    if (refreshed) item=await find();
  }
  const enabled=gate && item?.catalogOpen===true;
  res.set('Cache-Control','no-store').json({enabled,available:enabled && item?.state==='available',sold:item?.state==='sold',fulfillment:'cafe_pickup'});
});
const catalogStockAdmin = asyncHandler(async(req,res)=>{
  const slug=catalogEdition(req);
  const item=await Stock.findById(slug).select('state catalogOpen').lean();
  res.set('Cache-Control','no-store').json({state:item?.state||'unconfirmed',enabled:item?.catalogOpen===true,catalogReady:garmentsCatalogConfigured()});
});
const setCatalogStock = asyncHandler(async(req,res)=>{
  const slug=catalogEdition(req);
  const state=await updatePilotStock(Stock,req.body?.state,slug);
  res.set('Cache-Control','no-store').json({state});
});
const setCatalogCheckout = asyncHandler(async(req,res)=>{
  const slug=catalogEdition(req), enabled=req.body?.enabled;
  if (typeof enabled!=='boolean') throw Object.assign(new Error('Choose open or paused.'),{status:400});
  if(enabled){
    const [merchant]=await Promise.all([checkGarmentsMerchant(),getRates()]);
    if(!garmentsCatalogConfigured()||!merchant.liveKey||!merchant.chargesEnabled||merchant.merchantCountry!=='TH')
      throw Object.assign(new Error('GARMENTS card checkout is not ready.'),{status:409});
  }
  const updated=await Stock.updateOne({_id:slug,...(enabled?{state:'available'}:{})},{$set:{catalogOpen:enabled}});
  if(updated.matchedCount!==1) throw Object.assign(new Error('Confirm this edition is available at the café first.'),{status:409});
  res.set('Cache-Control','no-store').json({enabled});
});
const getShippingConfig = (req, res) => {
  res.set('Cache-Control', 'no-store').json({ success: true,
    countries: (defaultConfig.enabledDestinations || Object.keys(defaultConfig.countryZones))
      .filter(country => country === 'Thailand' || Date.now() < Date.parse(`${defaultConfig.reviewDueAt}T00:00:00Z`))
      .sort(),
    packagingGrams: defaultConfig.packagingGrams, service: defaultConfig.service,
    rateVersion: defaultConfig.version });
};
const quoteOrder = asyncHandler(async (req, res) => {
  const quote = await quoteFor(req.body, req.user._id);
  res.set('Cache-Control', 'no-store').json({ success: true, quote });
});
const createOrder = asyncHandler(async (req, res) => {
  const { shippingAddress, quoteId } = req.body;
  const garments = includesGarments(req.body?.orderItems);
  if (!garments && (typeof shippingAddress !== 'string' || !shippingAddress.trim() || shippingAddress.length > 2000)) {
    res.status(400);
    throw new Error('Enter a shipping address of at most 2,000 characters.');
  }
  const user = await User.findById(req.user._id);
  if (!user?.profileComplete || !user.phone) {
    res.status(400);
    throw new Error('Complete your profile and phone number before ordering.');
  }
  const quote = await quoteFor(req.body, req.user._id);
  assertQuoteAccepted(quote, quoteId);
  const { session, order } = await createCheckoutSession(quote, req.user._id, garments ? pilotAddress(req.body) : shippingAddress.trim(), user.phone);
  res.status(201).json({ success: true, sessionId: session.id, sessionUrl: session.url,
    order: { _id: order._id, totalAmount: order.totalAmount, shippingCost: order.shippingCost, currency: order.currency || 'USD', status: order.status } });
});

// @desc    ตรวจสอบสถานะการชำระเงิน
// @route   GET /api/orders/verify-payment/:sessionId
// @access  Private
const checkPaymentStatus = asyncHandler(async (req, res) => {
  const { sessionId } = req.params;
  
  if (!sessionId) {
    res.status(400);
    throw new Error('กรุณาระบุ session ID');
  }
  
  const { success, order } = await verifyPayment(sessionId, req.user._id);
  
  if (success) {
    res.json({
      success: true,
      isPaid: true,
      order: {
        _id: order._id,
        status: order.status,
        paidAt: order.paidAt
      }
    });
  } else {
    res.json({
      success: true,
      isPaid: false
    });
  }
});

// @desc    ดึงข้อมูลคำสั่งซื้อของผู้ใช้
// @route   GET /api/orders/myorders
// @access  Private
const getMyOrders = asyncHandler(async (req, res) => {
  const orders = await Order.find({ user: req.user._id })
    .sort({ createdAt: -1 });
  
  res.json({
    success: true,
    count: orders.length,
    orders
  });
});

// @desc    ดึงข้อมูลคำสั่งซื้อตาม ID
// @route   GET /api/orders/:id
// @access  Private
const getOrderById = asyncHandler(async (req, res) => {
  const order = await Order.findById(req.params.id)
    .populate('user', 'name email phone');
  
  if (order) {
    // ตรวจสอบว่าเป็นเจ้าของคำสั่งซื้อหรือเป็นแอดมิน
    if (order.user._id.toString() !== req.user._id.toString() && !req.user.isAdmin) {
      res.status(403);
      throw new Error('ไม่มีสิทธิ์เข้าถึงคำสั่งซื้อนี้');
    }
    
    res.json({
      success: true,
      order
    });
  } else {
    res.status(404);
    throw new Error('ไม่พบคำสั่งซื้อ');
  }
});

// @desc    ดึงข้อมูลคำสั่งซื้อทั้งหมด (สำหรับแอดมิน)
// @route   GET /api/orders
// @access  Private/Admin
const getOrders = asyncHandler(async (req, res) => {
  const orders = await Order.find({})
    .populate('user', 'name email')
    .sort({ createdAt: -1 });
  
  res.json({
    success: true,
    count: orders.length,
    orders
  });
});

// @desc    อัปเดตสถานะคำสั่งซื้อ (สำหรับแอดมิน)
// @route   PUT /api/orders/:id/status
// @access  Private/Admin
const updateOrderStatus = asyncHandler(async (req, res) => {
  const { status, trackingNumber } = req.body;
  
  // ตรวจสอบว่าสถานะถูกต้อง
  if (!Object.values(ORDER_STATUS).includes(status)) {
    res.status(400);
    throw new Error('สถานะไม่ถูกต้อง');
  }
  
  const order = await Order.findById(req.params.id);
  
  if (order) {
    if (isGarmentsQuote(order.checkoutQuote)) {
      if (!order.isPaid || ![ORDER_STATUS.SHIPPED, ORDER_STATUS.DELIVERED].includes(status) ||
          (status === ORDER_STATUS.SHIPPED && order.fulfillment !== 'shipping'))
        throw Object.assign(new Error('GARMENTS orders must be paid through checkout before fulfillment.'), { status: 409 });
    }
    // อัปเดตสถานะ
    order.status = status;
    
    // อัปเดต tracking number ถ้ามีการส่งมา
    if (trackingNumber !== undefined) {
      order.trackingNumber = trackingNumber;
    }
    
    // หากเปลี่ยนเป็นสถานะ PAID
    if (status === ORDER_STATUS.PAID && !order.isPaid) {
      order.isPaid = true;
      order.paidAt = Date.now();
    }
    
    // บันทึกข้อมูล
    const updatedOrder = await order.save();
    
    res.json({
      success: true,
      order: updatedOrder
    });
  } else {
    res.status(404);
    throw new Error('ไม่พบคำสั่งซื้อ');
  }
});

// @desc    อัปเดต tracking number (สำหรับแอดมิน)
// @route   PUT /api/orders/:id/tracking
// @access  Private/Admin
const updateTrackingNumber = asyncHandler(async (req, res) => {
  const { trackingNumber } = req.body;
  
  if (trackingNumber === undefined) {
    res.status(400);
    throw new Error('กรุณาระบุหมายเลขการจัดส่ง (Tracking Number)');
  }
  
  const order = await Order.findById(req.params.id);
  
  if (order) {
    if (isGarmentsQuote(order.checkoutQuote) && (!order.isPaid || order.fulfillment !== 'shipping'))
      throw Object.assign(new Error('Only paid shipping orders can receive tracking.'), { status: 409 });
    // อัปเดต tracking number
    order.trackingNumber = trackingNumber;
    
    // หากมีการเพิ่ม tracking number และสถานะยังเป็น pending หรือ paid
    // ให้อัพเดทสถานะเป็น shipped โดยอัตโนมัติ
    if (trackingNumber && (order.status === ORDER_STATUS.PENDING || order.status === ORDER_STATUS.PAID)) {
      order.status = ORDER_STATUS.SHIPPED;
    }
    
    // บันทึกข้อมูล
    const updatedOrder = await order.save();
    
    res.json({
      success: true,
      trackingNumber: updatedOrder.trackingNumber,
      status: updatedOrder.status
    });
  } else {
    res.status(404);
    throw new Error('ไม่พบคำสั่งซื้อ');
  }
});

// @desc    สร้าง checkout session ใหม่จาก order ที่มีอยู่ (สำหรับกลับไปชำระเงิน)
// @route   POST /api/orders/:id/retry-payment
// @access  Private
const retryPayment = asyncHandler(async (req, res) => {
  const order = await Order.findById(req.params.id);
  
  if (!order) {
    res.status(404);
    throw new Error('ไม่พบคำสั่งซื้อ');
  }
  
  // ตรวจสอบว่าเป็นเจ้าของคำสั่งซื้อหรือไม่
  if (order.user.toString() !== req.user._id.toString()) {
    res.status(403);
    throw new Error('ไม่มีสิทธิ์เข้าถึงคำสั่งซื้อนี้');
  }
  
  // ตรวจสอบว่ายังไม่ได้ชำระเงิน
  if (order.isPaid) {
    res.status(400);
    throw new Error('คำสั่งซื้อนี้ชำระเงินแล้ว');
  }
  
  if (order.status === ORDER_STATUS.CANCELED || !order.checkoutQuote?.quoteId) {
    res.status(409);
    throw new Error('Please start a new checkout to review current prices and shipping.');
  }
  const mixedOrder = isGarmentsQuote(order.checkoutQuote);
  if (mixedOrder) {
    const shirts = order.orderItems.filter(item => String(item.product) === SHIRT_ID);
    if (shirts.length) {
      const shirt = await Product.findById(SHIRT_ID);
      for (const item of shirts) {
        if (!shirtCanSell(shirt, item.size, item.colour))
          throw Object.assign(new Error(shirtStockMessage(item.size, item.colour)), { status: 409 });
      }
    }
  }
  const quote = mixedOrder ? order.checkoutQuote : await quoteFor({ orderItems: order.orderItems.map(item => ({
    product: String(item.product), quantity: item.quantity, ...(item.size ? { size: item.size } : {}), ...(item.colour ? { colour: item.colour } : {}) })),
    destinationCountry: order.destinationCountry, discountCode: order.discountCode }, req.user._id);
  assertQuoteAccepted(quote, order.checkoutQuote.quoteId);
  const { session } = await retryOrderCheckoutSession(order._id, quote);
  res.json({ success: true, sessionUrl: session.url, sessionId: session.id });
});

// @desc    ยกเลิกคำสั่งซื้อ (สำหรับผู้ใช้)
// @route   PUT /api/orders/:id/cancel
// @access  Private
const cancelOrder = asyncHandler(async (req, res) => {
  const order = await Order.findById(req.params.id);
  
  if (!order) {
    res.status(404);
    throw new Error('ไม่พบคำสั่งซื้อ');
  }
  
  // ตรวจสอบว่าเป็นเจ้าของคำสั่งซื้อหรือไม่
  if (order.user.toString() !== req.user._id.toString()) {
    res.status(403);
    throw new Error('ไม่มีสิทธิ์ยกเลิกคำสั่งซื้อนี้');
  }
  
  // ตรวจสอบว่ายังสามารถยกเลิกได้ (เฉพาะคำสั่งซื้อที่ยังไม่ได้จ่ายเงิน)
  if (order.isPaid) {
    res.status(400);
    throw new Error('ไม่สามารถยกเลิกคำสั่งซื้อที่ชำระเงินแล้ว กรุณาติดต่อฝ่ายสนับสนุนลูกค้า');
  }
  
  // ตรวจสอบว่าคำสั่งซื้อถูกยกเลิกไปแล้วหรือไม่
  if (order.status === ORDER_STATUS.CANCELED) {
    res.status(400);
    throw new Error('คำสั่งซื้อนี้ถูกยกเลิกไปแล้ว');
  }
  
  // Stop the Stripe session before accepting an unpaid-order cancellation.
  const updatedOrder = await cancelCheckoutSession(order._id);
  
  res.json({
    success: true,
    message: 'ยกเลิกคำสั่งซื้อเรียบร้อยแล้ว',
    order: updatedOrder
  });
});

module.exports = {
  catalogAvailability, catalogStockAdmin, setCatalogStock, setCatalogCheckout,
  garmentAvailability,
  garmentsPreflight,
  setGarmentAvailability,
  setGarmentsCheckoutEnabled,
  getShippingConfig,
  quoteOrder,
  createOrder,
  checkPaymentStatus,
  getMyOrders,
  getOrderById,
  getOrders,
  updateOrderStatus,
  updateTrackingNumber,
  retryPayment,
  cancelOrder
};