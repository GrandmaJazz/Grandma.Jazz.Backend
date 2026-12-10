// backend/src/models/Order.js
const mongoose = require('mongoose');
const { ORDER_STATUS } = require('../config/constants');

const orderItemSchema = mongoose.Schema({
  product: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Product',
    required: function () { return this.source !== 'garments'; }
  },
  source: { type: String, enum: ['grandma_jazz', 'garments'] },
  garment: { type: String, required: function () { return this.source === 'garments'; } },
  name: {
    type: String,
    required: true
  },
  colour: { type: String, enum: ['Cream', 'Black', 'Brown', 'White', 'Beige'] },
  size: { type: String, enum: ['S', 'M', 'L', 'XL', 'XXL'] },
  quantity: {
    type: Number,
    required: true,
    min: 1
  },
  price: {
    type: Number,
    required: true
  },
  image: {
    type: String,
    required: function () { return this.source !== 'garments'; }
  },
  weight: {
    type: Number,
    required: function () { return !this.source; }
  }
});

const orderSchema = mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true
    },
    orderItems: [orderItemSchema],
    shippingAddress: {
      type: String,
      required: true
    },
    contactPhone: {
      type: String,
      required: true
    },
    destinationCountry: {
      type: String,
      required: true
    },
    shippingCost: {
      type: Number,
      required: true,
      min: 0
    },
    currency: { type: String, enum: ['USD', 'GBP', 'THB', 'AUD', 'HKD', 'AED'], default: 'USD' },
    fulfillment: { type: String, enum: ['cafe_pickup', 'shipping'] },
    checkoutQuote: { type: mongoose.Schema.Types.Mixed },
    checkoutSessionId: { type: String },
    checkoutSessionAttempt: { type: Number, min: 1 },
    checkoutSessionLockToken: { type: String, select: false },
    checkoutSessionLockUntil: { type: Date, select: false },
    totalAmount: {
      type: Number,
      required: true
    },
    status: {
      type: String,
      required: true,
      enum: Object.values(ORDER_STATUS),
      default: ORDER_STATUS.PENDING
    },
    paymentId: {
      type: String
    },
    isPaid: {
      type: Boolean,
      default: false
    },
    paidAt: {
      type: Date
    },
    // เพิ่มฟิลด์ trackingNumber
    trackingNumber: {
      type: String,
      default: ''
    },
    // เพิ่มฟิลด์ส่วนลด
    discountCode: {
      type: String
    },
    discountAmount: {
      type: Number,
      default: 0,
      min: 0
    }
  },
  {
    timestamps: true
  }
);

const Order = mongoose.model('Order', orderSchema);

module.exports = Order;
