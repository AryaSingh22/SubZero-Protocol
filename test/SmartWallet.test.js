const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");

describe("SmartWallet ERC-4337 validation", function () {
  async function deployFixture() {
    // A plain account stands in for the EntryPoint so the test can call validateUserOp
    // directly and see what the wallet pays it.
    const [entryPoint, owner, other] = await ethers.getSigners();
    const SmartWallet = await ethers.getContractFactory("SmartWallet");
    const wallet = await SmartWallet.deploy(entryPoint.address, owner.address);
    const walletAddr = await wallet.getAddress();
    await owner.sendTransaction({ to: walletAddr, value: ethers.parseEther("1") });
    return { wallet, walletAddr, entryPoint, owner, other };
  }

  function userOp(sender, signature) {
    return {
      sender,
      nonce: 0,
      initCode: "0x",
      callData: "0x",
      callGasLimit: 100000,
      verificationGasLimit: 100000,
      preVerificationGas: 21000,
      maxFeePerGas: 1,
      maxPriorityFeePerGas: 1,
      paymasterAndData: "0x",
      signature,
    };
  }

  const userOpHash = ethers.keccak256(ethers.toUtf8Bytes("user op"));

  it("returns 0 for the owner's signature and pays the missing funds to the EntryPoint", async function () {
    const { wallet, walletAddr, entryPoint, owner } = await loadFixture(deployFixture);
    const signature = await owner.signMessage(ethers.getBytes(userOpHash));
    const op = userOp(walletAddr, signature);
    const missing = ethers.parseEther("0.01");

    expect(await wallet.connect(entryPoint).validateUserOp.staticCall(op, userOpHash, missing)).to.equal(0);
    await expect(wallet.connect(entryPoint).validateUserOp(op, userOpHash, missing)).to.changeEtherBalances(
      [walletAddr, entryPoint],
      [-missing, missing]
    );
  });

  it("pays nothing when the EntryPoint already holds enough", async function () {
    const { wallet, walletAddr, entryPoint, owner } = await loadFixture(deployFixture);
    const signature = await owner.signMessage(ethers.getBytes(userOpHash));
    await expect(
      wallet.connect(entryPoint).validateUserOp(userOp(walletAddr, signature), userOpHash, 0)
    ).to.changeEtherBalance(walletAddr, 0);
  });

  it("returns 1 for someone else's signature", async function () {
    const { wallet, walletAddr, entryPoint, other } = await loadFixture(deployFixture);
    const signature = await other.signMessage(ethers.getBytes(userOpHash));
    expect(
      await wallet.connect(entryPoint).validateUserOp.staticCall(userOp(walletAddr, signature), userOpHash, 0)
    ).to.equal(1);
  });

  it("returns 1 instead of reverting for a malformed signature", async function () {
    const { wallet, walletAddr, entryPoint } = await loadFixture(deployFixture);
    expect(
      await wallet.connect(entryPoint).validateUserOp.staticCall(userOp(walletAddr, "0x1234"), userOpHash, 0)
    ).to.equal(1);
  });

  it("only lets the EntryPoint call validateUserOp", async function () {
    const { wallet, walletAddr, owner } = await loadFixture(deployFixture);
    const signature = await owner.signMessage(ethers.getBytes(userOpHash));
    await expect(
      wallet.connect(owner).validateUserOp(userOp(walletAddr, signature), userOpHash, ethers.parseEther("0.5"))
    ).to.be.revertedWith("SmartWallet: only EntryPoint");
  });

  it("lets the owner withdraw ETH", async function () {
    const { wallet, walletAddr, owner } = await loadFixture(deployFixture);
    const amount = ethers.parseEther("0.3");
    await expect(wallet.connect(owner).withdraw(ethers.ZeroAddress, amount)).to.changeEtherBalance(walletAddr, -amount);
  });
});
