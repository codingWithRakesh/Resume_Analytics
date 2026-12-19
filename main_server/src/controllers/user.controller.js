import { asyncHandler } from "../utils/asyncHandler.js"
import { ApiResponse } from "../utils/apiResponse.js"
import { ApiError } from "../utils/apiError.js";
import User, { emailCollation } from "../models/user.model.js";
import jwt from "jsonwebtoken"
import sendemail from "../middlewares/sendotp.middleware.js";
import { randomBytes, randomInt } from "node:crypto";
import { verifiedFirebaseIdentity } from "../middlewares/user.middleware.js";
import OTP from "../models/otp.model.js";
import { uploadToImageKit } from "../utils/imageKit.js";
import { options } from "../constants.js";
import bcrypt from "bcrypt";
import { recordStreakVisit } from "../models/strikeCount.model.js";
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
const awsAcesskey = process.env.AWS_ACCESS_KEY
const awsSecreteKey = process.env.AWS_SECRET_KEY
const awsBucketsName = process.env.AWS_BUCKETS_NAME
const awsRegionName = process.env.AWS_REGION
const s3 = new S3Client({
    credentials: {
        accessKeyId: awsAcesskey,
        secretAccessKey: awsSecreteKey,
    },
    region: awsRegionName
})

const normalizeEmail = (email) => typeof email === "string" ? email.trim().toLowerCase() : "";
const freshOtp = () => ({ $gt: new Date(Date.now() - 10 * 60 * 1000) });

async function verifyGoogleEmail(req, email) {
    const header = req.get("Authorization");
    if (!header?.startsWith("Bearer ")) throw new ApiError(403, "Verify your email before registering.");
    const identity = await verifiedFirebaseIdentity(header.slice(7));
    if (identity.firebase?.sign_in_provider !== "google.com" || normalizeEmail(identity.email) !== email) {
        throw new ApiError(403, "Use the verified email from your Google account.");
    }
}

export const checkEmailAvailability = asyncHandler(async (req, res) => {
    const email = normalizeEmail(req.body?.email);
    if (!email) throw new ApiError(400, "An email address is required.");
    await verifyGoogleEmail(req, email);
    const exists = await User.exists({ email }).collation(emailCollation);
    return res.json(new ApiResponse(200, !exists, exists ? "This email already exists." : "This email does not exist."));
});

function startSession(res, user, status, message) {
    const token = jwt.sign({ userId: user._id, email: user.email }, process.env.JWT_SERECT, { expiresIn: "7d" });
    return res.status(status).cookie("authToken", token, options).json(new ApiResponse(status, null, message));
}

const sendOtp = asyncHandler(async (req, res) => {
    const email = normalizeEmail(req.body.email);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ApiError(400, "Enter a valid email address.");
    if (await User.exists({ email }).collation(emailCollation)) throw new ApiError(409, "You already have an account.");

    const otp = randomInt(100000, 1000000);
    console.log(otp)
    const referenceCode = randomBytes(16).toString("hex");
    await OTP.create({ email, OTPNO: otp, referenceCode, registrationToken: randomBytes(32).toString("hex") });
    await sendemail(email, otp);
    return res.status(200).json(new ApiResponse(200, { referenceCode }, "Check your email for the verification code."));
});

const verifyOtp = asyncHandler(async (req, res) => {
    const { referenceCode, otp } = req.body;
    if (typeof referenceCode !== "string" || !/^\d{6}$/.test(String(otp))) {
        throw new ApiError(400, "Enter the six-digit code from your email.");
    }
    const challenge = await OTP.findOneAndUpdate(
        { referenceCode, createdAt: freshOtp(), attempts: { $lt: 5 } },
        { $inc: { attempts: 1 } },
    ).lean();
    if (!challenge || String(challenge.OTPNO) !== String(otp)) {
        throw new ApiError(400, "Invalid or expired code. Try again or request a new code.");
    }
    return res.json(new ApiResponse(200, { registrationToken: challenge.registrationToken }, "Email verified."));
});

const defaultPhoto = "https://ik.imagekit.io/ufopzzlbh/nop.jpeg";

async function uploadPhoto(file) {
    if (!file.mimetype.startsWith("image/")) throw new ApiError(400, "Choose an image for your profile photo.");
    const upload = await uploadToImageKit(file.buffer, file.originalname);
    if (!upload?.url) throw new ApiError(502, "Could not upload the profile photo.");
    return upload.url;
}

export const updateProfile = asyncHandler(async (req, res) => {
    const { fullName, mobile, dob, gender, bio, removePhoto } = req.body;
    if (typeof fullName !== "string" || !fullName.trim()) throw new ApiError(400, "Enter your full name.");
    if (bio && (typeof bio !== "string" || bio.length > 300)) throw new ApiError(400, "Bio must be 300 characters or fewer.");
    if (mobile && (typeof mobile !== "string" || !/^[+\d()\s-]+$/.test(mobile) || !/^\d{7,15}$/.test(mobile.replace(/\D/g, "")))) {
        throw new ApiError(400, "Enter a valid mobile number.");
    }
    if (gender && !User.schema.path("gender").enumValues.includes(gender)) throw new ApiError(400, "Choose a valid gender.");
    if (dob && (typeof dob !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(dob) || !Number.isFinite(Date.parse(dob)) || Date.parse(dob) > Date.now())) {
        throw new ApiError(400, "Enter a valid date of birth.");
    }
    const changes = { fullName, mobile: mobile || null, dob: dob || null, gender: gender || null, userBio: bio || null };
    const generateRandomImageName = (bytes = 32) => {
        const array = new Uint8Array(bytes);
        crypto.getRandomValues(array);
        return Array.from(array, (byte) => byte.toString(16).padStart(2, '0')).join('');
    };
    const imageName = generateRandomImageName();
    console.log(req.user.imageUrl)
    if (req.file) {
        const paramsForDelete = {
            Bucket: awsBucketsName,
            Key: `profilePhoto/${req.user.imageUrl}`,
        }
       const deleteCommand = new DeleteObjectCommand(paramsForDelete)
       await s3.send(deleteCommand);

        const params = {
            Bucket: awsBucketsName,
            Key: `profilePhoto/${imageName}`,
            Body: req.file.buffer,
            ContentType: req.file.mimetype
        }
        const command = new PutObjectCommand(params);
        await s3.send(command);
        changes.imageUrl = imageName;

    }
    else if (removePhoto === "true") changes.imageUrl = defaultPhoto;
    const profile = await User.findByIdAndUpdate(req.user._id, { $set: changes }, { new: true, runValidators: true })
        .select("-password").lean();
    const getObjectParams = {
        Bucket: awsBucketsName,
        Key: `profilePhoto/${profile.imageUrl}`,
    }
    const command = new GetObjectCommand(getObjectParams);
    const url = await getSignedUrl(s3, command, { expiresIn: 3600 });
    profile.imageUrl = url;
    if (!profile) throw new ApiError(404, "User not found.");
    return res.json(new ApiResponse(200, profile, "Profile updated."));
});

const register = asyncHandler(async (req, res) => {
    const { fullName, password, bio, dob, gender, registrationToken } = req.body;
    const email = normalizeEmail(req.body.email);
    if (!email || typeof fullName !== "string" || !fullName.trim() || typeof password !== "string" || password.length < 6) {
        throw new ApiError(400, "Provide your email, full name, and a password of at least six characters.");
    }

    if (typeof registrationToken === "string" && registrationToken) {
        const proof = await OTP.exists({ email, registrationToken, createdAt: freshOtp() });
        if (!proof) throw new ApiError(403, "Request a new verification code for this email.");
    } else {
        await verifyGoogleEmail(req, email);
    }

    if (await User.exists({ email }).collation(emailCollation)) throw new ApiError(409, "You already have an account.");
    const generateRandomImageName = (bytes = 32) => {
        const array = new Uint8Array(bytes);
        crypto.getRandomValues(array);
        return Array.from(array, (byte) => byte.toString(16).padStart(2, '0')).join('');
    };
    const imageName = generateRandomImageName();
    if (req.file) {

        const params = {
            Bucket: awsBucketsName,
            Key: `profilePhoto/${imageName}`,
            Body: req.file.buffer,
            ContentType: req.file.mimetype
        }
        const command = new PutObjectCommand(params);
        await s3.send(command);

    }
    // const imageUrl = req.file ? await uploadPhoto(req.file) : defaultPhoto;
    let user;
    try {
        user = await User.create({ fullName, email, password: await bcrypt.hash(password, 12), imageUrl: imageName, userBio: bio, dob, gender, needsResumeUpload: true });
    } catch (error) {
        if (error.code === 11000) throw new ApiError(409, "You already have an account.");
        throw error;
    }
    return startSession(res, user, 201, "Account created.");
});

const login = asyncHandler(async (req, res) => {
    const email = normalizeEmail(req.body.email);
    const { password } = req.body;
    if (!email || typeof password !== "string" || !password) throw new ApiError(400, "Enter your email and password.");
    const user = await User.findOne({ email }).collation(emailCollation).lean();
    if (!user || !(await bcrypt.compare(password, user.password))) throw new ApiError(401, "Invalid email or password.");
    return startSession(res, user, 200, "User logged in successfully.");
});

const findUserDataForForgetPassword = asyncHandler(async (req, res) => {
    const { email } = req.body;
    if (!email) {
        throw new ApiError(400, 'Phone number is required.')
    }
    const findTheUserDataBoy = await User.findOne({ email }).select("-password").lean();
    if (!findTheUserDataBoy) {
        throw new ApiError(404, 'User not found')
    }
    if (findTheUserDataBoy) {
        return res.status(200).json(new ApiResponse(200, findTheUserDataBoy, 'Email retrive'))
    }
})
const forgetPassword = asyncHandler(async (req, res) => {
    const { newPassword, email } = req.body;
    if (!newPassword || !email) {
        throw new ApiError(400, 'All data not found')
    }
    const userDataBoy = await User.findOne({ email }).lean();
    if (!userDataBoy) {
        throw new ApiError(404, 'Invalid user email')
    }
    const slat = await bcrypt.genSalt(12);
    const haspass = await bcrypt.hash(newPassword, slat);
    await User.findByIdAndUpdate(userDataBoy._id, { $set: { password: haspass } }, { new: true })
    return res.status(200).json(new ApiResponse(200, null, 'Password changed Successfully'))

})

const getUserData = asyncHandler(async (req, res) => {
    const userData = req.user;
    console.log(userData)
    const getObjectParams = {
        Bucket: awsBucketsName,
        Key: `profilePhoto/${userData.imageUrl}`,
    }
    const command = new GetObjectCommand(getObjectParams);
    const url = await getSignedUrl(s3, command, { expiresIn: 3600 });
    userData.imageUrl = url;

    const { count, validUntil } = await recordStreakVisit(userData._id);
    return res.json(new ApiResponse(200, { userData, strikeday: count, streakValidUntil: validUntil }, "User profile retrieved."));
})


export { sendOtp, verifyOtp, register, login, findUserDataForForgetPassword, forgetPassword, getUserData }
