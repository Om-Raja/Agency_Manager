import "dotenv/config";
import express from "express";
import mongoose from "mongoose";

const app = express();
const PORT = process.env.PORT || 3001;

await mongoose.connect(process.env.MONGO_URI);
console.log("Database is connected!");

app.get("/", (req, res)=>{
    res.send("The app is working")
})

app.listen(PORT, (req, res)=> {
    console.log("The agency manager has started at port ", PORT)
});