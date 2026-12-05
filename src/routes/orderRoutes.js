//backend/src/routes/orderRoutes.js
const express = require('express');
const router = express.Router();
const {
  catalogAvailability, catalogStockAdmin, setCatalogStock, setCatalogCheckout,
  garmentAvailability, garmentsPreflight, setGarmentAvailability, setGarmentsCheckoutEnabled, getShippingConfig,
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
} = require('../controllers/orderController');
const { protect, admin, completeProfile } = require('../middleware/authMiddleware');
router.get('/garments-pilot', garmentAvailability);
router.get('/garments-pilot/preflight', protect, admin, garmentsPreflight);
router.put('/garments-pilot/checkout', protect, admin, setGarmentsCheckoutEnabled);
router.put('/garments-pilot', protect, admin, setGarmentAvailability);
router.get('/garments-stock/:slug', catalogAvailability);
router.get('/garments-stock/:slug/admin', protect, admin, catalogStockAdmin);
router.put('/garments-stock/:slug', protect, admin, setCatalogStock);
router.put('/garments-stock/:slug/checkout', protect, admin, setCatalogCheckout);
router.get('/shipping-config', getShippingConfig);
router.post('/quote', protect, quoteOrder);

// Routes สำหรับดึงข้อมูลคำสั่งซื้อทั้งหมด (แอดมิน) และสร้างคำสั่งซื้อใหม่
router
  .route('/')
  .get(protect, admin, getOrders)
  .post(protect, completeProfile, createOrder);

// Route สำหรับดึงคำสั่งซื้อของผู้ใช้
router.get('/myorders', protect, getMyOrders);

// Route สำหรับตรวจสอบสถานะการชำระเงิน
router.get('/verify-payment/:sessionId', protect, checkPaymentStatus);

// Routes สำหรับดึงข้อมูลคำสั่งซื้อตาม ID
router.get('/:id', protect, getOrderById);

// Route สำหรับอัปเดตสถานะคำสั่งซื้อ (แอดมิน)
router.put('/:id/status', protect, admin, updateOrderStatus);

// Route สำหรับอัปเดต tracking number (แอดมิน)
router.put('/:id/tracking', protect, admin, updateTrackingNumber);

// Route สำหรับสร้าง checkout session ใหม่ (retry payment)
router.post('/:id/retry-payment', protect, retryPayment);

// Route สำหรับยกเลิกคำสั่งซื้อ (สำหรับผู้ใช้)
router.put('/:id/cancel', protect, cancelOrder);

module.exports = router;