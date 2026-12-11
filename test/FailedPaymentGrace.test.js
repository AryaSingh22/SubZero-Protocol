const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const DAY = 24 * 60 * 60;

// A subscription whose payments keep failing must be cancelled once the
// grace period (7 days) has passed since the unpaid charge first came due.
// Before this fix every failed retry pushed the deadline forward, so it
// was never cancelled.

async function signApproval(owner, wallet, token, spender, amount) {
  const { chainId } = await ethers.provider.getNetwork();
  const nonce = await wallet.getSubscriptionNonce(token, spender);
  const deadline = (await time.latest()) + 3600;
  const signature = await owner.signTypedData(
    { name: "SmartWallet", version: "1", chainId, verifyingContract: wallet.target },
    {
      SubscriptionApproval: [
        { name: "token", type: "address" },
        { name: "spender", type: "address" },
        { name: "amount", type: "uint256" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    },
    { token, spender, amount, nonce, deadline }
  );
  await wallet.connect(owner).approveSubscription(token, spender, amount, nonce, deadline, signature);
}

async function deployWallet(owner) {
  const MockEntryPoint = await ethers.getContractFactory("MockEntryPoint");
  const entryPoint = await MockEntryPoint.deploy();
  const Factory = await ethers.getContractFactory("SmartWalletFactory");
  const factory = await Factory.deploy(entryPoint.target);
  await factory.createWallet(owner.address, 0);
  const address = await factory.getWalletAddress(owner.address, 0);
  return ethers.getContractAt("SmartWallet", address);
}

describe("Failed payment grace period", function () {
  describe("SubscriptionManagerV2", function () {
    const PRICE = ethers.parseUnits("10", 6);
    let deployer, user, beneficiary, manager, token, wallet, subId;

    beforeEach(async function () {
      [deployer, user, beneficiary] = await ethers.getSigners();
      const MockERC20 = await ethers.getContractFactory("MockERC20");
      token = await MockERC20.deploy("USD Coin", "USDC", ethers.parseUnits("1000000", 6));
      const Manager = await ethers.getContractFactory("SubscriptionManagerV2");
      manager = await Manager.deploy(deployer.address);
      await manager.addSupportedToken(token.target, 6, "USDC", ethers.parseUnits("1", 6), true);
      await manager.setRelayerAuthorization(deployer.address, true);
      // Weekly plan, no trial
      await manager.createPlan("Weekly", "w", token.target, PRICE, 1, 0, 0, beneficiary.address, 0, "{}");

      wallet = await deployWallet(user);
      await token.transfer(wallet.target, PRICE * 10n);
      // Enough approval for exactly one charge
      await signApproval(user, wallet, token.target, manager.target, PRICE);

      await manager.subscribe(0, wallet.target, user.address, true, "{}");
      subId = 0;
      await time.increase(7 * DAY);
      await manager.chargeSubscriber(subId); // succeeds, uses up the approval
      expect((await manager.userSubscriptions(subId)).totalPayments).to.equal(1n);
    });

    it("retries daily, then cancels after the grace period", async function () {
      const dueAt = (await manager.userSubscriptions(subId)).nextBillingTime;
      await time.increaseTo(dueAt);

      await expect(manager.chargeSubscriber(subId))
        .to.emit(manager, "PaymentFailed")
        .withArgs(subId, "insufficient approval", (v) => v > dueAt);
      expect(await manager.paymentFailingSince(subId)).to.equal(dueAt);

      let retries = 1;
      while ((await manager.userSubscriptions(subId)).isActive) {
        await time.increase(DAY);
        await manager.chargeSubscriber(subId);
        retries++;
        expect(retries).to.be.lessThan(12); // before the fix this looped forever
      }

      const latest = BigInt(await time.latest());
      expect(latest).to.be.gte(dueAt + 7n * BigInt(DAY));
      expect(latest).to.be.lt(dueAt + 9n * BigInt(DAY));
      expect(await manager.paymentFailingSince(subId)).to.equal(0n);
      expect(await manager.totalActiveSubscriptions()).to.equal(0n);
      expect((await manager.getPlan(0)).currentSubscriptions).to.equal(0n);
    });

    it("a successful retry clears the failure so the next grace period starts fresh", async function () {
      const dueAt = (await manager.userSubscriptions(subId)).nextBillingTime;
      await time.increaseTo(dueAt);
      await manager.chargeSubscriber(subId); // fails
      await time.increase(5 * DAY);
      await manager.chargeSubscriber(subId); // still failing, inside the grace period
      expect((await manager.userSubscriptions(subId)).isActive).to.equal(true);

      await signApproval(user, wallet, token.target, manager.target, PRICE * 2n);
      await time.increase(DAY);
      await expect(manager.chargeSubscriber(subId)).to.emit(manager, "Charged");
      expect(await manager.paymentFailingSince(subId)).to.equal(0n);

      // Next charge fails once approval runs out again; a fresh 7 days applies
      const nextDue = (await manager.userSubscriptions(subId)).nextBillingTime;
      await time.increaseTo(nextDue);
      await manager.chargeSubscriber(subId); // succeeds (second approved charge)
      const thirdDue = (await manager.userSubscriptions(subId)).nextBillingTime;
      await time.increaseTo(thirdDue);
      await expect(manager.chargeSubscriber(subId)).to.emit(manager, "PaymentFailed");
      expect(await manager.paymentFailingSince(subId)).to.equal(thirdDue);
      expect((await manager.userSubscriptions(subId)).isActive).to.equal(true);
    });

    it("batch charging follows the same grace period", async function () {
      const dueAt = (await manager.userSubscriptions(subId)).nextBillingTime;
      await time.increaseTo(dueAt);
      let calls = 0;
      while ((await manager.userSubscriptions(subId)).isActive) {
        await manager.batchChargeSubscribers([subId]);
        calls++;
        expect(calls).to.be.lessThan(12);
        await time.increase(DAY);
      }
      expect(await manager.paymentFailingSince(subId)).to.equal(0n);
    });

    it("chargeSubscriber still rejects a charge that isn't due", async function () {
      await expect(manager.chargeSubscriber(subId)).to.be.revertedWith(
        "SubscriptionManagerV2: billing not due"
      );
    });
  });

  describe("SubscriptionManager (V1)", function () {
    it("cancels a never-paying subscription after the grace period", async function () {
      const [owner, user, relayer, beneficiary] = await ethers.getSigners();
      const MockERC20 = await ethers.getContractFactory("MockERC20");
      const token = await MockERC20.deploy("Test", "TEST", ethers.parseEther("1000"));
      const Manager = await ethers.getContractFactory("SubscriptionManager");
      const manager = await Manager.deploy(owner.address);
      await manager.setRelayerAuthorization(relayer.address, true);
      await manager.createPlan("P", "p", token.target, ethers.parseEther("10"), 30 * DAY, 0, beneficiary.address);

      const wallet = await deployWallet(user);
      // No approval given, so every charge fails
      await manager.connect(relayer).subscribe(0, wallet.target, user.address, true);
      const dueAt = (await manager.getSubscription(0)).nextBillingTime;
      await time.increaseTo(dueAt);

      await expect(manager.connect(relayer).chargeSubscriber(0)).to.emit(manager, "PaymentFailed");
      expect(await manager.paymentFailingSince(0)).to.equal(dueAt);

      let retries = 1;
      while ((await manager.getSubscription(0)).isActive) {
        await time.increase(DAY);
        await manager.connect(relayer).chargeSubscriber(0);
        retries++;
        expect(retries).to.be.lessThan(12);
      }
      expect(await manager.paymentFailingSince(0)).to.equal(0n);
    });
  });
});
